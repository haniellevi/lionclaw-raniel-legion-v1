// SPEC-001 §12.8 (SP-11.7): Lion-SDK stream-event -> StreamChunk translator.
//
// Mapping (SPEC §12.8):
//   text delta             -> { type: 'text', content }
//   tool call start        -> { type: 'tool_call', tool, input }
//   tool result            -> { type: 'tool_result', tool, result: <string> }
//                              + audit entry + artifact detector pass (delegated)
//   mcp_call invocation    -> { type: 'tool_call', tool: 'mcp:<server>.<tool>', input }
//   Agent invocation       -> { type: 'tool_call', tool: 'Agent', input }
//   Skill invocation       -> { type: 'tool_call', tool: 'Skill', input }
//   error                  -> { type: 'error', error }
//   done                   -> { type: 'done', content: sessionId }
//   usage                  -> { type: 'usage', usage }
//   context_usage           -> { type: 'context_usage', contextUsage }
//   artifact               -> { type: 'artifact', artifact }
//
// Provider reasoning is DROPPED (SPEC §12.8 note: no 'thinking' chunk type in
// SPEC 001 because the renderer does not support it).

import {
  captureToolResult,
  captureToolUse,
} from '../artifact-detector';
import type { ArtifactData, StreamChunk } from '../../../src/types';
import { insertAuditEntry } from '../db';
import { createLogger } from '../logger';
import { recordActivity, isWriteTool, deriveToolDetail } from '../activity-log';

const logger = createLogger('lion-sdk-stream');

export interface LionStreamTranslatorOptions {
  sessionId: string;
  emit: (chunk: StreamChunk) => void;
  subagent?: string;
  /**
   * SPEC K2 v2 (secao 5.5): turno (derivado do DB no backend) a que pertence a
   * atividade. Carimbado no `recordActivity`. Default 0 quando nao resolvido.
   */
  turnIndex?: number;
}

export interface LionStreamTranslator {
  emitText(delta: string): void;
  emitToolCall(toolUseId: string, name: string, input: Record<string, unknown>): void;
  emitToolResult(toolUseId: string, name: string, result: string, isError?: boolean): void;
  emitError(err: unknown): void;
  emitUsage(usage: NonNullable<StreamChunk['usage']>): void;
  emitContextUsage(contextUsage: NonNullable<StreamChunk['contextUsage']>): void;
  emitDone(): void;
}

function stringifyMaybe(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function emitArtifactIfAny(emit: (c: StreamChunk) => void, artifact: ArtifactData | null): void {
  if (!artifact) return;
  emit({ type: 'artifact', artifact });
}

/**
 * Compose the renderer-facing tool label for an MCP invocation.
 * SPEC §12.8 says: `tool: 'mcp:<server>.<tool>'`.
 */
export function mcpToolLabel(serverId: string, tool: string): string {
  return `mcp:${serverId}.${tool}`;
}

export function createLionStreamTranslator(
  opts: LionStreamTranslatorOptions,
): LionStreamTranslator {
  const { sessionId, emit, subagent, turnIndex = 0 } = opts;

  return {
    emitText(delta: string): void {
      if (!delta) return;
      emit({ type: 'text', content: delta });
    },

    emitToolCall(toolUseId, name, input): void {
      try {
        const artifact = captureToolUse(toolUseId, name, input);
        emitArtifactIfAny(emit, artifact);
      } catch (e) {
        logger.debug({ err: e, tool: name }, 'captureToolUse threw');
      }
      emit({ type: 'tool_call', tool: name, input });
      try {
        insertAuditEntry({
          sessionId,
          subagent,
          eventType: 'tool_call',
          toolName: name,
          input: stringifyMaybe(input),
        });
      } catch (e) {
        logger.debug({ err: e }, 'audit insert for tool_call failed');
      }
      // SPEC K2 v2 (secao 5.5): atividade da tool propria do lion. O translator
      // ja tem id+input -> deriva file/command do input no start. `mcp:*`
      // (call_agent) ja coberto no v1 -> ignorar (nao duplicar).
      if (!name.startsWith('mcp:')) {
        const detail = deriveToolDetail(name, input);
        recordActivity(
          sessionId,
          turnIndex,
          {
            id: toolUseId,
            kind: 'tool',
            phase: 'start',
            label: name,
            status: 'running',
            toolName: name,
            file: detail.file,
            command: detail.command,
            description: detail.description,
            startedAt: new Date().toISOString(),
          },
          emit,
        );
      }
    },

    emitToolResult(toolUseId, name, result, isError): void {
      try {
        const artifact = captureToolResult(toolUseId, result, !!isError);
        emitArtifactIfAny(emit, artifact);
      } catch (e) {
        logger.debug({ err: e, tool: name }, 'captureToolResult threw');
      }
      emit({ type: 'tool_result', tool: name, result });
      try {
        insertAuditEntry({
          sessionId,
          subagent,
          eventType: 'tool_result',
          toolName: name,
          output: result,
        });
      } catch (e) {
        logger.debug({ err: e }, 'audit insert for tool_result failed');
      }
      // SPEC K2 v2 (secao 5.5): fim da tool propria do lion. status/changed no
      // mesmo id (phase:'end'). CHANGED-PARITY: write sem erro -> changed:true;
      // leitura (nao-write, sem erro) -> changed:false, para o badge "leu"
      // aparecer aqui igual ao claude. Com erro -> undefined.
      if (!name.startsWith('mcp:')) {
        recordActivity(
          sessionId,
          turnIndex,
          {
            id: toolUseId,
            kind: 'tool',
            phase: 'end',
            label: name,
            toolName: name,
            status: isError ? 'error' : 'done',
            changed: isError ? undefined : isWriteTool(name),
            endedAt: new Date().toISOString(),
          },
          emit,
        );
      }
    },

    emitError(err): void {
      const message = err instanceof Error ? err.message : String(err);
      emit({ type: 'error', error: message });
    },

    emitUsage(usage): void {
      emit({ type: 'usage', usage });
    },

    emitContextUsage(contextUsage): void {
      emit({ type: 'context_usage', contextUsage });
    },

    emitDone(): void {
      emit({ type: 'done', content: sessionId });
    },
  };
}
