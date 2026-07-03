/**
 * Stream ao vivo + timeout duro do builder (workflow-builder.ts).
 *
 * ABI-safe: runBuilder nao importa db.ts; o executeAgent e injetado por deps.
 *
 * Cobre:
 *  1. emitChunk recebe a atividade do agente (tool_call com detalhe derivado do
 *     input da tool, progresso de texto com throttle e done ao materializar);
 *  2. o timeout duro aborta uma geracao pendurada (sem template semeado o erro
 *     tipado sobe; o chunk 'error' e emitido antes do abort).
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBuilder, WorkflowBuilderError } from '../dynamic-workflows/workflow-builder';
import type {
  AgentExecutionRequest,
  AgentExecutionResult,
} from '../agent-runtime/types';
import type {
  DynamicWorkflowContextBundle,
  DynamicWorkflowStreamChunk,
} from '../../../src/types/dynamic-workflow';

function fakeBundle(projectPath: string): DynamicWorkflowContextBundle {
  return {
    projectPath,
    specSha256: 'deadbeef',
    agentCatalogSnapshot: [],
    protectedPaths: [],
    relevantFiles: [],
    baselineCommands: [],
    git: null,
    repoGraph: null,
  } as unknown as DynamicWorkflowContextBundle;
}

function fakeResult(output: string): AgentExecutionResult {
  return {
    output,
    accumulatedText: '',
    textBlocks: [],
    model: 'fake-model',
    metrics: { costUsd: 0.1 },
  } as unknown as AgentExecutionResult;
}

describe('runBuilder stream ao vivo (kind builder)', () => {
  let runDir: string;

  afterEach(() => {
    if (runDir) rmSync(runDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('emite tool_call com detalhe, progresso de texto e done', async () => {
    runDir = mkdtempSync(join(tmpdir(), 'dwf-builder-stream-'));
    const chunks: DynamicWorkflowStreamChunk[] = [];

    const pkg = {
      workflowJs: 'export const meta = { name: "x", phases: [] }',
      manifest: { version: 1, name: 'x', nodes: [], gates: [] },
    };

    const execute = async (req: AgentExecutionRequest): Promise<AgentExecutionResult> => {
      req.onToolUseComplete?.('Read', { file_path: '/repo/src/main.ts' });
      req.onToolUseComplete?.('Grep', { pattern: 'ipcMain.handle' });
      req.onText?.('um pedaco grande do pacote sendo escrito');
      return fakeResult(JSON.stringify(pkg));
    };

    const out = await runBuilder(
      {
        runDir,
        specText: 'SPEC de teste',
        bundle: fakeBundle('/repo'),
      },
      {
        executeAgent: execute,
        useSeededTemplate: false,
        emitChunk: (c) => chunks.push(c),
      },
    );

    expect(out.fallback).toBe(false);

    const toolChunks = chunks.filter((c) => c.type === 'tool_call');
    expect(toolChunks).toHaveLength(2);
    expect(toolChunks[0]).toMatchObject({
      kind: 'builder',
      toolName: 'Read',
      content: '/repo/src/main.ts',
    });
    expect(toolChunks[1]).toMatchObject({
      kind: 'builder',
      toolName: 'Grep',
      content: 'ipcMain.handle',
    });
    // runId do chunk = basename do runDir.
    expect(toolChunks[0].runId).toBe(runDir.split('/').pop());

    const textChunks = chunks.filter((c) => c.type === 'text');
    expect(textChunks.length).toBeGreaterThanOrEqual(1);
    expect(textChunks[0].content).toContain('escrevendo pacote');

    const done = chunks.filter((c) => c.type === 'done');
    expect(done).toHaveLength(1);
    expect(done[0].content).toBe('pacote gerado');
  });

  it('timeout duro aborta geracao pendurada e emite chunk de erro', async () => {
    vi.useFakeTimers();
    runDir = mkdtempSync(join(tmpdir(), 'dwf-builder-timeout-'));
    const chunks: DynamicWorkflowStreamChunk[] = [];

    // Execute que NUNCA resolve sozinho: so rejeita quando o abort dispara.
    const execute = (req: AgentExecutionRequest): Promise<AgentExecutionResult> =>
      new Promise((_resolve, reject) => {
        req.abortController.signal.addEventListener('abort', () =>
          reject(new Error('abortado pelo watchdog')),
        );
      });

    const pending = runBuilder(
      {
        runDir,
        specText: 'SPEC de teste',
        bundle: fakeBundle('/repo'),
      },
      {
        executeAgent: execute,
        useSeededTemplate: false, // sem fallback: o erro tipado deve subir
        emitChunk: (c) => chunks.push(c),
      },
    );
    // Evita unhandled rejection enquanto os timers avancam.
    const guarded = pending.catch((err: unknown) => err);

    await vi.advanceTimersByTimeAsync(10 * 60_000 + 5);

    const err = await guarded;
    expect(err).toBeInstanceOf(WorkflowBuilderError);
    expect((err as WorkflowBuilderError).code).toBe('builder-execution-failed');

    const errorChunks = chunks.filter((c) => c.type === 'error');
    expect(errorChunks).toHaveLength(1);
    expect(errorChunks[0].content).toContain('excedeu');
  });
});
