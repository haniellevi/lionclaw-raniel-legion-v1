import type { VoiceTranscriptionModel } from '../types';

export const DEFAULT_VOICE_TRANSCRIPTION_MODEL: VoiceTranscriptionModel = 'whisper-1';

export const VOICE_TRANSCRIPTION_MODELS: Array<{
  id: VoiceTranscriptionModel;
  label: string;
  description: string;
  provider: 'openai' | 'local';
  filename?: string;
  downloadUrl?: string;
  sizeLabel?: string;
}> = [
  {
    id: 'whisper-1',
    label: 'Whisper-1',
    description: 'Padrao atual, estavel e compativel com o fluxo existente.',
    provider: 'openai',
  },
  {
    id: 'gpt-4o-mini-transcribe',
    label: 'GPT-4o mini Transcribe',
    description: 'Mais novo, rapido e com melhor acuracia que Whisper original.',
    provider: 'openai',
  },
  {
    id: 'gpt-4o-transcribe',
    label: 'GPT-4o Transcribe',
    description: 'Mais forte para transcricoes com sotaque, ruido e termos tecnicos.',
    provider: 'openai',
  },
  {
    id: 'local-whisper-small',
    label: 'Local Whisper small',
    description: 'Local via whisper.cpp. Leve e rapido; requer download sob demanda.',
    provider: 'local',
    filename: 'ggml-small.bin',
    downloadUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
    sizeLabel: '466 MiB',
  },
  {
    id: 'local-whisper-medium',
    label: 'Local Whisper medium',
    description: 'Local via whisper.cpp. Melhor qualidade, ainda razoavel para tempo real.',
    provider: 'local',
    filename: 'ggml-medium.bin',
    downloadUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin',
    sizeLabel: '1.5 GiB',
  },
  {
    id: 'local-whisper-large-v3-turbo-q5_0',
    label: 'Local Whisper large-v3-turbo q5',
    description: 'Local quantizado. Ponto doce para qualidade alta com menor arquivo.',
    provider: 'local',
    filename: 'ggml-large-v3-turbo-q5_0.bin',
    downloadUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin',
    sizeLabel: '547 MiB',
  },
  {
    id: 'local-whisper-large-v3-turbo',
    label: 'Local Whisper large-v3-turbo',
    description: 'Local premium para conversa por voz. Requer maquina forte.',
    provider: 'local',
    filename: 'ggml-large-v3-turbo.bin',
    downloadUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin',
    sizeLabel: '1.5 GiB',
  },
  {
    id: 'local-whisper-large-v3',
    label: 'Local Whisper large-v3',
    description: 'Local com qualidade maxima, mais pesado e menos indicado para baixa latencia.',
    provider: 'local',
    filename: 'ggml-large-v3.bin',
    downloadUrl: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin',
    sizeLabel: '2.9 GiB',
  },
];

const MODEL_IDS = new Set<string>(VOICE_TRANSCRIPTION_MODELS.map((model) => model.id));

export function isVoiceTranscriptionModel(value: string): value is VoiceTranscriptionModel {
  return MODEL_IDS.has(value);
}

export function isLocalVoiceTranscriptionModel(value: VoiceTranscriptionModel): boolean {
  return value.startsWith('local-whisper-');
}

export function getLocalWhisperModelFilename(model: VoiceTranscriptionModel): string | null {
  return VOICE_TRANSCRIPTION_MODELS.find((entry) => entry.id === model)?.filename ?? null;
}

export function getLocalWhisperModelDownloadUrl(model: VoiceTranscriptionModel): string | null {
  return VOICE_TRANSCRIPTION_MODELS.find((entry) => entry.id === model)?.downloadUrl ?? null;
}
