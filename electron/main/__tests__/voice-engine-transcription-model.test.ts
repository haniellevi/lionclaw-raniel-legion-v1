import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const state = vi.hoisted(() => ({
  settings: {} as Record<string, string | undefined>,
  lionHome: '/tmp/lion-voice-test-home',
  requestedModels: [] as string[],
  requestedSpeechVoiceIds: [] as string[],
}));

vi.mock('../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../secrets-vault', () => ({
  getSecret: vi.fn(async (key: string) => {
    if (key === 'OPENAI_API_KEY') return 'openai-key';
    if (key === 'ELEVENLABS_API_KEY') return 'elevenlabs-key';
    return null;
  }),
}));

vi.mock('../db', () => ({
  getSetting: vi.fn((key: string) => state.settings[key]),
}));

vi.mock('../paths', () => ({
  getLionClawHome: () => state.lionHome,
}));

vi.mock('child_process', () => ({
  execFile: vi.fn((...args: unknown[]) => {
    const callback = args[args.length - 1];
    if (typeof callback === 'function') {
      callback(new Error('not found'), '', '');
    }
  }),
}));

import {
  DEFAULT_ELEVENLABS_VOICE_ID,
  generateSpeech,
  getLocalWhisperModelStatus,
  getLocalWhisperRuntimeStatus,
  installLocalWhisperRuntime,
  transcribeAudio,
} from '../voice-engine';

function installFetchMock() {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const urlText = String(url);
    if (urlText.includes('/text-to-speech/')) {
      state.requestedSpeechVoiceIds.push(
        decodeURIComponent(urlText.match(/\/text-to-speech\/([^?]+)/)?.[1] ?? ''),
      );
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      } as Response;
    }

    const body = init?.body as FormData;
    state.requestedModels.push(String(body.get('model') ?? ''));
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ text: 'transcricao ok' }),
    } as Response;
  });
}

describe('voice-engine transcription model selection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    state.settings = {};
    state.requestedModels = [];
    state.requestedSpeechVoiceIds = [];
    installFetchMock();
  });

  it('defaults to whisper-1', async () => {
    await transcribeAudio(Buffer.from('audio').toString('base64'));

    expect(state.requestedModels).toEqual(['whisper-1']);
  });

  it('uses the configured OpenAI transcription model', async () => {
    state.settings.voice_transcription_model = 'gpt-4o-transcribe';

    await transcribeAudio(Buffer.from('audio').toString('base64'));

    expect(state.requestedModels).toEqual(['gpt-4o-transcribe']);
  });

  it('uses explicit, configured, then fallback ElevenLabs voice IDs for TTS', async () => {
    state.settings.voice_id = 'stored-voice';

    await generateSpeech('ola', ' explicit-voice ');
    await generateSpeech('ola', ' ');

    state.settings.voice_id = '';
    await generateSpeech('ola');

    expect(state.requestedSpeechVoiceIds).toEqual([
      'explicit-voice',
      'stored-voice',
      DEFAULT_ELEVENLABS_VOICE_ID,
    ]);
  });

  it('falls back to whisper-1 for invalid stored values', async () => {
    state.settings.voice_transcription_model = 'not-a-transcriber';

    await transcribeAudio(Buffer.from('audio').toString('base64'));

    expect(state.requestedModels).toEqual(['whisper-1']);
  });

  it('does not call OpenAI when a local model is selected but not installed', async () => {
    state.settings.voice_transcription_model = 'local-whisper-large-v3-turbo';

    await expect(
      transcribeAudio(Buffer.from('audio').toString('base64')),
    ).rejects.toThrow('Modelo Whisper local nao encontrado');

    expect(state.requestedModels).toEqual([]);
  });

  it('resolves local model paths under LionClaw home, not the project cwd', async () => {
    const status = await getLocalWhisperModelStatus('local-whisper-large-v3-turbo');

    expect(status.path).toBe('/tmp/lion-voice-test-home/models/whisper/ggml-large-v3-turbo.bin');
    expect(status.installed).toBe(false);
  });

  it('resolves local runtime paths under LionClaw home, not the project cwd', async () => {
    const status = await getLocalWhisperRuntimeStatus();
    const expectedCli = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';

    expect(status.managedPath).toBe(path.join(
      state.lionHome,
      'bin',
      'whisper.cpp',
      'v1.8.4',
      `${process.platform}-${process.arch}`,
      expectedCli,
    ));
    if (!status.installed) {
      expect(status.path).toBeUndefined();
    }
  });

  it('reports missing build tools before trying the local source fallback', async () => {
    if (process.platform === 'win32') return;
    if (fs.existsSync(path.join(
      process.cwd(),
      'resources',
      'whisper.cpp',
      `${process.platform}-${process.arch}`,
      'whisper-cli',
    ))) return;

    await expect(installLocalWhisperRuntime()).rejects.toThrow(
      'Ferramentas ausentes para fallback de desenvolvimento: git, make, cmake',
    );
  });
});
