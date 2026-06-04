// SPEC-001 §12.6 (SP-11.3f): Lion-SDK AskUserQuestion tool.
//
// Bridges to existing `chat:ask-question` IPC via `sendAskQuestion` in
// `ask-question.ts`. Blocks until the renderer answers (or the underlying
// 5min timeout fires). Mirrors what permission-guard does for AskUserQuestion
// in the Claude SDK path, but as a tool dispatch path rather than a SDK guard.

import type { BrowserWindow } from 'electron';
import { sendAskQuestion } from '../../ask-question';
import type { AskQuestion, AskQuestionResponse } from '../../../../src/types';

export interface AskUserInput {
  questions: AskQuestion[];
}

export interface AskUserToolResult {
  ok: boolean;
  answers?: AskQuestionResponse['answers'];
  annotations?: AskQuestionResponse['annotations'];
  error?: string;
}

export interface AskUserDeps {
  getWindow: () => BrowserWindow | null;
  /** Override for tests. Default uses sendAskQuestion from ask-question.ts. */
  sender?: typeof sendAskQuestion;
}

export async function lionAskUserQuestion(
  input: AskUserInput,
  deps: AskUserDeps,
): Promise<AskUserToolResult> {
  if (!input || !Array.isArray(input.questions) || input.questions.length === 0) {
    return { ok: false, error: 'AskUserQuestion: questions vazio.' };
  }
  const send = deps.sender ?? sendAskQuestion;
  try {
    const response = await send(deps.getWindow, input.questions);
    return {
      ok: true,
      answers: response.answers,
      annotations: response.annotations,
    };
  } catch (e) {
    return {
      ok: false,
      error: `AskUserQuestion falhou: ${(e as Error).message}`,
    };
  }
}
