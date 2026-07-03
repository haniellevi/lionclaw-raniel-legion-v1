/**
 * Testes do adapter policy-aware por runtime (SPEC-010, S08,
 * workflow-agent-adapter.ts).
 *
 * ABI-safe: importa SO modulos de servico. resolveConfig/claudeCompat/codex/
 * localModelRound sao INJETADOS (executors e bridge mockados), entao o
 * agent-runtime e o SDK nunca entram no grafo do vitest. Cobre:
 *  - AC-3: agentId obrigatorio; label nunca resolve agente real;
 *  - AC-4 por MECANISMO: guard deny no Claude-compatible (canUseTool composto);
 *    sandbox derivado do access no codex; (o dispatcher local tem teste proprio);
 *  - AC-6/AC-7: metrics normalizadas + persistidas via callback (onNodeRunResult);
 *  - DRIFT (risco 19): ADAPTER_RUNTIME_CASES cobre exatamente AgentConfig['runtime'].
 */

import { describe, it, expect } from 'vitest';
import {
  runNodeAgent,
  createComposedCanUseTool,
  partitionSdkTools,
  isCommandAllowed,
  filterMcpServersByPolicy,
  dispatchFamilyOf,
  ADAPTER_RUNTIME_CASES,
  type AdapterRuntime,
  type ClaudeCompatBackend,
  type CreateCodexSessionFn,
  type WorkflowAdapterDeps,
  type NodeRunResult,
} from '../dynamic-workflows/workflow-agent-adapter';
import { deriveNodeExecutionPolicy } from '../dynamic-workflows/workflow-policy';
import { WorkflowPathGuard } from '../dynamic-workflows/workflow-path-guard';
import type { AgentQueryConfig } from '../agent-config-resolver';
import type { AgentConfig } from '../../../src/types';

const ROOT = process.cwd();

/** Config resolvida fake (sem tocar DB). runtime e tools parametrizaveis. */
function fakeResolved(over: Partial<AgentQueryConfig>): AgentQueryConfig {
  return {
    model: 'opus-test',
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

/** Backend Claude-compatible fake: devolve tokens fixos + ecoa as options. */
function fakeClaudeBackend(
  capture?: (args: Parameters<ClaudeCompatBackend>[0]) => void,
): ClaudeCompatBackend {
  return async (input) => {
    capture?.(input);
    return {
      output: 'resposta do agente',
      model: input.model,
      inputTokens: 1000,
      outputTokens: 200,
    };
  };
}

describe('workflow-agent-adapter: drift vs AgentConfig[runtime] (risco 19)', () => {
  it('ADAPTER_RUNTIME_CASES cobre EXATAMENTE os runtimes de node de AgentConfig', () => {
    // Lista canonica do union AgentConfig['runtime']. ATENCAO (risco 19): este
    // array e tipado como AgentConfig['runtime'][], mas um literal de array NAO
    // precisa ser exaustivo - adicionar um membro ao union NAO quebra este
    // literal no compile. A guarda real do drift e esta igualdade de Set: se o
    // union ganhar um runtime que o adapter nao cobrir (ou vice-versa), a
    // comparacao abaixo quebra em runtime. Mantenha este array em sincronia com
    // o union manualmente ao adicionar um runtime novo (ex: 'kimi' do SPEC-011).
    const canonical: AgentConfig['runtime'][] = [
      'cloud',
      'local',
      'external',
      'codex',
      'kimi',
      'zai',
      'minimax-tp',
    ];
    const adapterKeys = Object.keys(ADAPTER_RUNTIME_CASES).sort();
    expect(adapterKeys).toEqual([...canonical].sort());
  });

  it('toda chave do adapter e um AgentConfig[runtime] valido (assignabilidade)', () => {
    for (const key of Object.keys(ADAPTER_RUNTIME_CASES)) {
      // Atribuicao type-checada: se uma chave nao for do union, nao compila.
      const r: AgentConfig['runtime'] = key as AdapterRuntime;
      expect(typeof r).toBe('string');
    }
  });

  it('dispatchFamilyOf mapeia familias e devolve null p/ runtime desconhecido', () => {
    expect(dispatchFamilyOf('cloud')).toBe('claude-compatible');
    expect(dispatchFamilyOf('zai')).toBe('claude-compatible');
    expect(dispatchFamilyOf('codex')).toBe('codex');
    expect(dispatchFamilyOf('local')).toBe('local-family');
    expect(dispatchFamilyOf('external')).toBe('local-family');
    expect(dispatchFamilyOf('lion-sdk')).toBeNull();
    expect(dispatchFamilyOf('google-genai')).toBeNull(); // nao e AgentConfig[runtime]
  });
});

describe('workflow-agent-adapter: canUseTool composto (AC-4 cloud, 8.3)', () => {
  function policyFor(access: 'read-only' | 'workspace-write', allowBash = false) {
    return deriveNodeExecutionPolicy(
      { allowedTools: ['Read', 'Write', 'Edit', 'Bash'], mcpServers: [], runtime: 'cloud' },
      {
        nodeId: 'n1',
        agentId: 'a1',
        access,
        allowedTools: ['Read', 'Write', 'Edit', 'Bash'],
        allowBash,
        allowedCommands: allowBash ? ['npm test', 'tsc'] : [],
      },
      { runId: 'r1', workspaceRoot: ROOT, cwd: ROOT },
      'canUseTool',
    );
  }

  it('read-only: NEGA Write/Edit/Bash incondicionalmente (independente do prompt)', () => {
    const policy = policyFor('read-only');
    const guard = new WorkflowPathGuard({ workspaceRoot: ROOT });
    const canUse = createComposedCanUseTool(policy, guard);
    expect(canUse({ toolName: 'Write', input: { file_path: `${ROOT}/a` } }).behavior).toBe('deny');
    expect(canUse({ toolName: 'Edit', input: { file_path: `${ROOT}/a` } }).behavior).toBe('deny');
    expect(canUse({ toolName: 'Bash', input: { command: 'ls' } }).behavior).toBe('deny');
    // tool segura: allow.
    expect(canUse({ toolName: 'Read', input: { file_path: `${ROOT}/a` } }).behavior).toBe('allow');
  });

  it('rota lateral (Task/Agent/dynamic_workflow_*) e DENY estrutural sempre (AC-20)', () => {
    const policy = policyFor('workspace-write');
    const guard = new WorkflowPathGuard({ workspaceRoot: ROOT });
    const canUse = createComposedCanUseTool(policy, guard);
    expect(canUse({ toolName: 'Task', input: {} }).behavior).toBe('deny');
    expect(canUse({ toolName: 'Agent', input: {} }).behavior).toBe('deny');
    expect(canUse({ toolName: 'dynamic_workflow_create', input: {} }).behavior).toBe('deny');
    expect(canUse({ toolName: 'pipeline_drive', input: {} }).behavior).toBe('deny');
  });

  it('writer: Write dentro da raiz e permitido; fora da raiz e negado (path guard)', () => {
    const policy = policyFor('workspace-write');
    const guard = new WorkflowPathGuard({ workspaceRoot: ROOT });
    const canUse = createComposedCanUseTool(policy, guard);
    expect(canUse({ toolName: 'Write', input: { file_path: `${ROOT}/ok.txt` } }).behavior).toBe('allow');
    expect(canUse({ toolName: 'Write', input: { file_path: '/etc/passwd' } }).behavior).toBe('deny');
  });

  it('writer: Bash negado sem allowBash; permitido so para comando da allowlist', () => {
    const noBash = policyFor('workspace-write', false);
    const guard = new WorkflowPathGuard({ workspaceRoot: ROOT });
    expect(
      createComposedCanUseTool(noBash, guard)({ toolName: 'Bash', input: { command: 'npm test' } })
        .behavior,
    ).toBe('deny');

    const withBash = policyFor('workspace-write', true);
    const canUse = createComposedCanUseTool(withBash, guard);
    expect(canUse({ toolName: 'Bash', input: { command: 'npm test' } }).behavior).toBe('allow');
    expect(canUse({ toolName: 'Bash', input: { command: 'rm -rf /' } }).behavior).toBe('deny');
  });

  it('MCP tool-level (8.3): subset explicito NEGA tool fora dele e PERMITE dentro', () => {
    // Node concede o servidor repo-graph mas estreita para 1 unica tool: a outra
    // tool do MESMO servidor (concedido) deve ser negada pelo refinamento de tool.
    const policy = deriveNodeExecutionPolicy(
      {
        allowedTools: [],
        mcpServers: [{ 'repo-graph': { command: 'x' } }],
        runtime: 'cloud',
      },
      {
        nodeId: 'n1',
        access: 'read-only',
        allowedMcpServers: ['repo-graph'],
        allowedMcpTools: ['mcp__repo-graph__read_file'],
      },
      { runId: 'r1', workspaceRoot: ROOT, cwd: ROOT },
      'canUseTool',
    );
    // sanity: a policy de fato carrega o subset (computado pela S04).
    expect(policy.allowedMcpTools).toEqual(['mcp__repo-graph__read_file']);
    const guard = new WorkflowPathGuard({ workspaceRoot: ROOT });
    const canUse = createComposedCanUseTool(policy, guard);
    expect(canUse({ toolName: 'mcp__repo-graph__read_file', input: {} }).behavior).toBe('allow');
    expect(canUse({ toolName: 'mcp__repo-graph__delete_file', input: {} }).behavior).toBe('deny');
  });

  it('MCP tool-level (8.3): allowedMcpTools VAZIO permite todas as tools do servidor', () => {
    // Default 8.3: sem subset explicito, qualquer tool MCP (de servidor concedido,
    // ja filtrado por servidor antes) passa pelo canUseTool.
    const policy = deriveNodeExecutionPolicy(
      {
        allowedTools: [],
        mcpServers: [{ 'repo-graph': { command: 'x' } }],
        runtime: 'cloud',
      },
      { nodeId: 'n1', access: 'read-only', allowedMcpServers: ['repo-graph'] },
      { runId: 'r1', workspaceRoot: ROOT, cwd: ROOT },
      'canUseTool',
    );
    expect(policy.allowedMcpTools).toEqual([]);
    const guard = new WorkflowPathGuard({ workspaceRoot: ROOT });
    const canUse = createComposedCanUseTool(policy, guard);
    expect(canUse({ toolName: 'mcp__repo-graph__read_file', input: {} }).behavior).toBe('allow');
    expect(canUse({ toolName: 'mcp__repo-graph__delete_file', input: {} }).behavior).toBe('allow');
  });
});

describe('workflow-agent-adapter: helpers de policy/tools', () => {
  it('partitionSdkTools separa guard-gated (fora) das seguras (auto-aprovadas)', () => {
    const policy = deriveNodeExecutionPolicy(
      { allowedTools: ['Read', 'Grep', 'Write', 'Bash'], mcpServers: [], runtime: 'cloud' },
      {
        nodeId: 'n1',
        access: 'workspace-write',
        allowedTools: ['Read', 'Grep', 'Write', 'Bash'],
        allowBash: true,
        allowedCommands: ['npm test'],
      },
      { runId: 'r1', workspaceRoot: ROOT, cwd: ROOT },
      'canUseTool',
    );
    const { autoApproved, guardRouted } = partitionSdkTools(policy);
    expect(autoApproved).toEqual(expect.arrayContaining(['Read', 'Grep']));
    expect(autoApproved).not.toContain('Write');
    expect(autoApproved).not.toContain('Bash');
    expect(guardRouted).toEqual(expect.arrayContaining(['Write', 'Bash']));
  });

  it('isCommandAllowed: match por prefixo de token, nao substring', () => {
    expect(isCommandAllowed('npm test', ['npm test'])).toBe(true);
    expect(isCommandAllowed('npm test -- --watch', ['npm test'])).toBe(true);
    expect(isCommandAllowed('npm', ['npm test'])).toBe(false);
    expect(isCommandAllowed('format c:', ['rm'])).toBe(false);
    expect(isCommandAllowed('anything', [])).toBe(false);
  });

  it('filterMcpServersByPolicy mantem so os servidores efetivos', () => {
    const policy = deriveNodeExecutionPolicy(
      {
        allowedTools: [],
        mcpServers: [{ 'repo-graph': { command: 'x' } }, { 'knowledge-base': { command: 'y' } }],
        runtime: 'cloud',
      },
      { nodeId: 'n1', access: 'read-only', allowedMcpServers: ['repo-graph'] },
      { runId: 'r1', workspaceRoot: ROOT, cwd: ROOT },
      'canUseTool',
    );
    const filtered = filterMcpServersByPolicy(
      [{ 'repo-graph': { command: 'x' } }, { 'knowledge-base': { command: 'y' } }],
      policy,
    );
    expect(filtered).toHaveLength(1);
    expect(Object.keys(filtered[0])[0]).toBe('repo-graph');
  });
});

describe('workflow-agent-adapter: runNodeAgent (AC-3/AC-6/AC-7)', () => {
  const baseInput = {
    runId: 'run-1',
    agentId: 'a1',
    grants: { nodeId: 'n1', agentId: 'a1', access: 'read-only' as const, allowedTools: ['Read'] },
    workspace: { runId: 'run-1', workspaceRoot: ROOT, cwd: ROOT },
    prompt: 'faca o trabalho',
  };

  it('AC-3: agentId vazio falha sem resolver agente (label nunca resolve)', async () => {
    let resolverCalled = false;
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => {
        resolverCalled = true;
        return fakeResolved({});
      },
    };
    const res = await runNodeAgent({ ...baseInput, agentId: '   ' }, deps);
    expect(res.ok).toBe(false);
    expect(res.failureClass).toBe('logic');
    expect(res.errorMessage).toContain('agentId obrigatorio');
    expect(resolverCalled).toBe(false);
  });

  it('AC-7: cloud roda pelo backend e persiste metrics normalizadas via callback', async () => {
    const sink: NodeRunResult[] = [];
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'cloud', allowedTools: ['Read'] }),
      claudeCompat: fakeClaudeBackend(),
      onNodeRunResult: (r) => sink.push(r),
    };
    const res = await runNodeAgent(baseInput, deps);
    expect(res.ok).toBe(true);
    expect(res.runtime).toBe('cloud');
    expect(res.family).toBe('claude-compatible');
    expect(res.cost?.costStatus).toBe('known');
    expect(res.cost?.inputTokens).toBe(1000);
    expect(res.cost?.outputTokens).toBe(200);
    expect(res.mechanism).toBe('canUseTool');
    // metrics persistidas via callback (o runner S11 grava).
    expect(sink).toHaveLength(1);
    expect(sink[0].output).toBe('resposta do agente');
  });

  it('AC-4 cloud: o backend recebe allowedTools SEM guard-gated + canUseTool composto', async () => {
    let captured: Parameters<ClaudeCompatBackend>[0] | undefined;
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () =>
        fakeResolved({ runtime: 'cloud', allowedTools: ['Read', 'Write', 'Bash'] }),
      claudeCompat: fakeClaudeBackend((a) => (captured = a)),
    };
    // node read-only: Write/Bash nao entram no auto-aprovado; canUseTool nega.
    await runNodeAgent(baseInput, deps);
    expect(captured).toBeDefined();
    expect(captured!.allowedTools).not.toContain('Write');
    expect(captured!.allowedTools).not.toContain('Bash');
    const decision = captured!.canUseTool({ toolName: 'Write', input: { file_path: `${ROOT}/x` } });
    expect(decision.behavior).toBe('deny');
  });

  it('AC-4 codex: sandbox derivado do access (read-only -> read-only)', async () => {
    let codexOpts: Parameters<CreateCodexSessionFn>[0] | undefined;
    const fakeCreate: CreateCodexSessionFn = async (opts) => {
      codexOpts = opts;
      return {
        threadId: 't',
        send: async () => ({
          threadId: 't',
          content: 'feito',
          filesChanged: [],
          commandsRun: [],
          usage: {
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 5,
            reasoningOutputTokens: 0,
            totalTokens: 15,
          },
          status: 'completed' as const,
          applyPatchFailures: 0,
          applyPatchFailureSamples: [],
        }),
        reply: async () => {
          throw new Error('nao usado');
        },
        close: () => undefined,
      };
    };
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'codex', allowedTools: [] }),
      createCodexSession: fakeCreate,
    };
    const res = await runNodeAgent(baseInput, deps);
    expect(res.ok).toBe(true);
    expect(res.runtime).toBe('codex');
    expect(codexOpts?.sandbox).toBe('read-only');
    expect(codexOpts?.ownerKind).toBe('pipeline');
    expect(codexOpts?.projectId).toBe('run-1');
    // A5.1: ownerId UNICO por node (runId:nodeId) para reapSameScope nao casar irmaos do mesmo run.
    expect(codexOpts?.ownerId).toBe('dynamic-workflow:run-1:n1');
    expect(codexOpts?.approvalPolicy).toBe('never');
  });

  it('AC-4 codex writer: sandbox workspace-write quando access workspace-write', async () => {
    let codexOpts: Parameters<CreateCodexSessionFn>[0] | undefined;
    const fakeCreate: CreateCodexSessionFn = async (opts) => {
      codexOpts = opts;
      return {
        threadId: 't',
        send: async () => ({
          threadId: 't',
          content: 'ok',
          filesChanged: [],
          commandsRun: [],
          usage: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 0,
          },
          status: 'completed' as const,
          applyPatchFailures: 0,
          applyPatchFailureSamples: [],
        }),
        reply: async () => {
          throw new Error('x');
        },
        close: () => undefined,
      };
    };
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'codex' }),
      createCodexSession: fakeCreate,
    };
    await runNodeAgent(
      {
        ...baseInput,
        grants: { nodeId: 'n1', access: 'workspace-write', allowedTools: [] },
      },
      deps,
    );
    expect(codexOpts?.sandbox).toBe('workspace-write');
  });

  it('falha do backend e capturada e classificada (nao derruba o adapter)', async () => {
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'cloud', allowedTools: ['Read'] }),
      claudeCompat: async () => {
        throw new Error('Rate limit exceeded');
      },
    };
    const res = await runNodeAgent(baseInput, deps);
    expect(res.ok).toBe(false);
    expect(res.failureClass).toBe('provider-limit');
    expect(res.errorMessage).toContain('Rate limit');
  });

  it('codex + allowBash agora PASSA o preflight e executa (o sandbox contem o shell)', async () => {
    let created = false;
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'codex' }),
      createCodexSession: async () => {
        created = true;
        return {
          threadId: 't',
          send: async () => ({
            threadId: 't',
            content: 'feito',
            filesChanged: [],
            commandsRun: [],
            usage: {
              inputTokens: 10,
              cachedInputTokens: 0,
              outputTokens: 5,
              reasoningOutputTokens: 0,
              totalTokens: 15,
            },
            status: 'completed' as const,
            applyPatchFailures: 0,
            applyPatchFailureSamples: [],
          }),
          reply: async () => {
            throw new Error('x');
          },
          close: () => undefined,
        };
      },
    };
    const res = await runNodeAgent(
      {
        ...baseInput,
        grants: {
          nodeId: 'n1',
          access: 'workspace-write',
          allowedTools: ['Bash'],
          allowBash: true,
        },
      },
      deps,
    );
    expect(res.ok).toBe(true);
    // NAO bloqueado no preflight: codex contem o shell pelo sandbox workspace-write.
    expect(created).toBe(true);
  });

  it('preflight bloqueia allowBash em runtime SEM allowlist E SEM sandbox (local) ANTES de executar', async () => {
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'local' }),
    };
    const res = await runNodeAgent(
      {
        ...baseInput,
        grants: {
          nodeId: 'n1',
          access: 'workspace-write',
          allowedTools: ['Bash'],
          allowBash: true,
        },
      },
      deps,
    );
    expect(res.ok).toBe(false); // local nao tem allowlist nem sandbox -> sem contencao
    expect(res.errorMessage).toContain('Bash');
  });
});

describe('workflow-agent-adapter: forced structured output (SPEC-010 sec 3/5.1, S08)', () => {
  const baseInput = {
    runId: 'run-1',
    agentId: 'a1',
    grants: { nodeId: 'n1', agentId: 'a1', access: 'read-only' as const, allowedTools: ['Read'] },
    workspace: { runId: 'run-1', workspaceRoot: ROOT, cwd: ROOT },
    prompt: 'gere o plano',
  };
  const SCHEMA = { name: 'plan', type: 'object' as const, required: ['sprints'] };

  it('node SEM schema: caminho legado, sem structuredOutput (texto cru)', async () => {
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'cloud', allowedTools: ['Read'] }),
      claudeCompat: fakeClaudeBackend(),
    };
    const res = await runNodeAgent(baseInput, deps);
    expect(res.ok).toBe(true);
    expect(res.structuredOutput).toBeUndefined();
    expect(res.output).toBe('resposta do agente');
  });

  it('forced-tool (cloud): usa o `structured` do backend e devolve em structuredOutput', async () => {
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'cloud', allowedTools: ['Read'] }),
      claudeCompat: async (input) => ({
        output: 'ignorado',
        model: input.model,
        inputTokens: 100,
        outputTokens: 20,
        structured: { sprints: [{ id: 's0' }] },
      }),
    };
    const res = await runNodeAgent({ ...baseInput, outputSchema: SCHEMA }, deps);
    expect(res.ok).toBe(true);
    expect(res.structuredOutput).toEqual({ sprints: [{ id: 's0' }] });
  });

  it('parse-repair (codex): extrai o objeto do texto e valida', async () => {
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'codex', allowedTools: [] }),
      // Backend codex e via createCodexSession; aqui simulamos com claudeCompat NAO
      // usado - codex despacha por createCodexSession. Usamos um fake de sessao que
      // cospe JSON no texto.
      createCodexSession: async () => ({
        threadId: 't',
        send: async () => ({
          threadId: 't',
          content: 'aqui esta: {"sprints":[{"id":"s0"}]}',
          filesChanged: [],
          commandsRun: [],
          usage: {
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 5,
            reasoningOutputTokens: 0,
            totalTokens: 15,
          },
          status: 'completed' as const,
          applyPatchFailures: 0,
          applyPatchFailureSamples: [],
        }),
        reply: async () => {
          throw new Error('x');
        },
        close: () => undefined,
      }),
    };
    const res = await runNodeAgent({ ...baseInput, outputSchema: SCHEMA }, deps);
    expect(res.ok).toBe(true);
    expect(res.structuredOutput).toEqual({ sprints: [{ id: 's0' }] });
  });

  it('reprompt bounded: 1a saida invalida, 2a corrige (feedback anexado ao prompt)', async () => {
    const prompts: string[] = [];
    let call = 0;
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'cloud', allowedTools: ['Read'] }),
      claudeCompat: async (input) => {
        prompts.push(input.prompt);
        call++;
        // 1a sem `sprints`; 2a corrige.
        return {
          output: call === 1 ? '{"foo":1}' : '{"sprints":[]}',
          model: input.model,
          inputTokens: 50,
          outputTokens: 10,
        };
      },
    };
    const res = await runNodeAgent({ ...baseInput, outputSchema: SCHEMA }, deps);
    expect(res.ok).toBe(true);
    expect(res.structuredOutput).toEqual({ sprints: [] });
    expect(call).toBe(2);
    // O custo de AMBAS as attempts foi somado (50+50 input, 10+10 output).
    expect(res.cost?.inputTokens).toBe(100);
    expect(res.cost?.outputTokens).toBe(20);
    // 2a attempt recebeu o feedback (erro da 1a) anexado ao prompt.
    expect(prompts[1]).toContain('sprints');
  });

  it('saida fora do schema apos retries -> failureClass schema (AC-6)', async () => {
    const deps: WorkflowAdapterDeps = {
      resolveConfig: async () => fakeResolved({ runtime: 'cloud', allowedTools: ['Read'] }),
      claudeCompat: async (input) => ({
        output: '{"foo":1}', // nunca tem `sprints`
        model: input.model,
        inputTokens: 10,
        outputTokens: 5,
      }),
    };
    const res = await runNodeAgent(
      { ...baseInput, outputSchema: SCHEMA, maxSchemaAttempts: 2 },
      deps,
    );
    expect(res.ok).toBe(false);
    expect(res.failureClass).toBe('schema');
    expect(res.structuredOutput).toBeUndefined();
    expect(res.errorMessage).toContain('sprints');
  });
});
