import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import { createLogger } from './logger';
import { getSecret } from './secrets-vault';
import { getSetting } from './db';
import { getLionClawHome } from './paths';
import {
  DEFAULT_VOICE_TRANSCRIPTION_MODEL,
  getLocalWhisperModelDownloadUrl,
  getLocalWhisperModelFilename,
  isLocalVoiceTranscriptionModel,
  isVoiceTranscriptionModel,
} from '../../src/constants/transcription-models';
import type { VoiceTranscriptionModel } from '../../src/types';

const logger = createLogger('voice-engine');
export const DEFAULT_ELEVENLABS_VOICE_ID = 'RGymW84CSmfVugnA5tvA';
const execFileAsync = promisify(execFile);
const WHISPER_CPP_VERSION = 'v1.8.4';
const MIN_WHISPER_CLI_BYTES = 100_000;

type AudioFormat = 'webm' | 'ogg' | 'mp3' | 'wav' | 'm4a' | 'flac' | 'mp4' | 'mpeg' | 'mpga';

const MIME_TYPES: Record<AudioFormat, string> = {
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  mp4: 'audio/mp4',
  mpeg: 'audio/mpeg',
  mpga: 'audio/mpeg',
};

function getVoiceTranscriptionModel(): VoiceTranscriptionModel {
  const configured = getSetting('voice_transcription_model') || '';
  return isVoiceTranscriptionModel(configured)
    ? configured
    : DEFAULT_VOICE_TRANSCRIPTION_MODEL;
}

export async function transcribeAudio(
  audioBase64: string,
  format: AudioFormat = 'webm',
): Promise<string> {
  const audioBuffer = Buffer.from(audioBase64, 'base64');
  return transcribeAudioBuffer(audioBuffer, {
    format,
    filename: `recording.${format}`,
  });
}

export async function transcribeAudioFile(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase().replace('.', '');
  const format = (ext in MIME_TYPES ? ext : 'mp3') as AudioFormat;
  const audioBuffer = await fsPromises.readFile(filePath);
  return transcribeAudioBuffer(audioBuffer, {
    format,
    filename: path.basename(filePath),
  });
}

async function transcribeAudioBuffer(
  audioBuffer: Buffer,
  opts: { format: AudioFormat; filename: string },
): Promise<string> {
  const model = getVoiceTranscriptionModel();
  if (isLocalVoiceTranscriptionModel(model)) {
    return transcribeWithLocalWhisper(audioBuffer, opts, model);
  }

  const apiKey = await getSecret('OPENAI_API_KEY');
  if (!apiKey) throw new Error('OPENAI_API_KEY nao configurada. Configure no Vault para usar transcricao de audio.');

  const blob = new Blob([new Uint8Array(audioBuffer)], { type: MIME_TYPES[opts.format] });

  const formData = new FormData();
  formData.append('file', blob, opts.filename);
  formData.append('model', model);
  formData.append('language', 'pt');
  formData.append('response_format', 'json');

  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}` },
    body: formData,
  });

  if (!response.ok) {
    const errorText = await response.text();
    logger.error({ status: response.status, errorText, model }, 'OpenAI STT failed');
    throw new Error(`OpenAI STT failed: ${response.status} ${response.statusText}`);
  }

  const result = await response.json() as { text?: string };
  logger.info({ model, textLength: result.text?.length }, 'OpenAI transcription complete');
  return result.text || '';
}

function getLocalWhisperModelPath(model: VoiceTranscriptionModel): string {
  const filename = getLocalWhisperModelFilename(model);
  if (!filename) {
    throw new Error(`Modelo de transcricao local invalido: ${model}`);
  }
  const configuredPath = getSetting('voice_local_whisper_model_path') || '';
  if (configuredPath.trim()) return configuredPath;
  return path.join(getLionClawHome(), 'models', 'whisper', filename);
}

function getDefaultLocalWhisperModelPath(model: VoiceTranscriptionModel): string {
  const filename = getLocalWhisperModelFilename(model);
  if (!filename) {
    throw new Error(`Modelo de transcricao local invalido: ${model}`);
  }
  return path.join(getLionClawHome(), 'models', 'whisper', filename);
}

function getLocalWhisperRuntimeDir(): string {
  return path.join(
    getLionClawHome(),
    'bin',
    'whisper.cpp',
    WHISPER_CPP_VERSION,
    `${process.platform}-${process.arch}`,
  );
}

function whisperCliFilename(): string {
  return process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
}

function getManagedWhisperCliPath(): string {
  return path.join(getLocalWhisperRuntimeDir(), whisperCliFilename());
}

function fileExists(filePath: string | undefined): boolean {
  return !!filePath && fs.existsSync(filePath);
}

function isUsableWhisperCliPath(filePath: string | undefined): boolean {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    return fs.statSync(filePath).size >= MIN_WHISPER_CLI_BYTES;
  } catch {
    return false;
  }
}

function getResourceCandidates(...segments: string[]): string[] {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return [
    resourcesPath ? path.join(resourcesPath, ...segments) : null,
    path.join(process.cwd(), 'resources', ...segments),
  ].filter((candidate): candidate is string => !!candidate);
}

function getFirstExistingResourceCandidate(...segments: string[]): string | null {
  const candidates = getResourceCandidates(...segments);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0] ?? null;
}

function getBundledWhisperRuntimeDir(): string | null {
  return getFirstExistingResourceCandidate('whisper.cpp', `${process.platform}-${process.arch}`);
}

function getBundledWhisperCliPath(): string | null {
  const dir = getBundledWhisperRuntimeDir();
  return dir ? path.join(dir, whisperCliFilename()) : null;
}

function executableFilename(name: string): string {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

function getManagedFfmpegPath(): string {
  return path.join(
    getLionClawHome(),
    'bin',
    'ffmpeg',
    `${process.platform}-${process.arch}`,
    executableFilename('ffmpeg'),
  );
}

function getBundledFfmpegPath(): string | null {
  return getFirstExistingResourceCandidate(
    'ffmpeg',
    `${process.platform}-${process.arch}`,
    executableFilename('ffmpeg'),
  );
}

async function findPathCommand(command: string): Promise<string | null> {
  const lookup = process.platform === 'win32'
    ? { cmd: 'where', args: [command] }
    : { cmd: 'sh', args: ['-lc', `command -v ${command}`] };
  try {
    const { stdout } = await execFileAsync(lookup.cmd, lookup.args, { timeout: 5_000 });
    const first = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
    return first ?? null;
  } catch {
    return null;
  }
}

async function resolveWhisperCliPath(): Promise<string> {
  const configuredPath = getSetting('voice_local_whisper_binary_path') || '';
  if (configuredPath.trim()) return configuredPath;

  const managedPath = getManagedWhisperCliPath();
  if (isUsableWhisperCliPath(managedPath)) return managedPath;

  const bundledPath = getBundledWhisperCliPath();
  if (isUsableWhisperCliPath(bundledPath ?? undefined)) return bundledPath as string;

  const envPath = process.env.WHISPER_CPP_BIN || process.env.WHISPER_CLI_PATH || '';
  if (envPath.trim()) return envPath;

  const fromPath = await findPathCommand('whisper-cli');
  if (fromPath) return fromPath;

  return managedPath;
}

async function resolveFfmpegPath(): Promise<string> {
  const configuredPath = getSetting('voice_local_ffmpeg_path') || '';
  if (configuredPath.trim()) return configuredPath;

  const bundledPath = getBundledFfmpegPath();
  if (fileExists(bundledPath ?? undefined)) return bundledPath as string;

  const managedPath = getManagedFfmpegPath();
  if (fileExists(managedPath)) return managedPath;

  const envPath = process.env.FFMPEG_PATH || '';
  if (envPath.trim()) return envPath;

  const fromPath = await findPathCommand('ffmpeg');
  if (fromPath) return fromPath;

  return managedPath;
}

export async function getLocalWhisperRuntimeStatus(): Promise<{
  installed: boolean;
  path?: string;
  managedPath: string;
  bundledPath?: string;
  externalPath?: string;
  source?: 'custom' | 'managed' | 'bundled' | 'path';
}> {
  const configuredPath = getSetting('voice_local_whisper_binary_path') || '';
  const managedPath = getManagedWhisperCliPath();
  const bundledPath = getBundledWhisperCliPath() ?? undefined;

  if (configuredPath.trim() && isUsableWhisperCliPath(configuredPath)) {
    return { installed: true, path: configuredPath, managedPath, bundledPath, source: 'custom' };
  }
  if (isUsableWhisperCliPath(managedPath)) {
    return { installed: true, path: managedPath, managedPath, bundledPath, source: 'managed' };
  }
  if (isUsableWhisperCliPath(bundledPath)) {
    return { installed: true, path: bundledPath, managedPath, bundledPath, source: 'bundled' };
  }

  const externalPath = await findPathCommand('whisper-cli') ?? undefined;
  if (externalPath) {
    return { installed: true, path: externalPath, managedPath, bundledPath, externalPath, source: 'path' };
  }

  return { installed: false, managedPath, bundledPath };
}

async function copyDirectoryContents(fromDir: string, toDir: string): Promise<void> {
  await fsPromises.mkdir(toDir, { recursive: true });
  const entries = await fsPromises.readdir(fromDir, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(fromDir, entry.name);
    const to = path.join(toDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryContents(from, to);
    } else if (entry.isFile()) {
      await fsPromises.copyFile(from, to);
      if (process.platform !== 'win32' && entry.name === whisperCliFilename()) {
        await fsPromises.chmod(to, 0o755).catch(() => undefined);
      }
    }
  }
}

async function findFileRecursive(root: string, names: string[]): Promise<string | null> {
  let entries: fs.Dirent[];
  try {
    entries = await fsPromises.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && names.includes(entry.name)) return full;
    if (entry.isDirectory()) {
      const found = await findFileRecursive(full, names);
      if (found) return found;
    }
  }
  return null;
}

async function findUsableWhisperCli(root: string): Promise<string | null> {
  const preferred = path.join(root, 'build', 'bin', whisperCliFilename());
  if (isUsableWhisperCliPath(preferred)) return preferred;

  const candidates: Array<{ path: string; size: number }> = [];
  async function visit(dir: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && entry.name === whisperCliFilename()) {
        const stat = await fsPromises.stat(full).catch(() => null);
        if (stat && stat.size >= MIN_WHISPER_CLI_BYTES) {
          candidates.push({ path: full, size: stat.size });
        }
      }
    }
  }

  await visit(root);
  candidates.sort((a, b) => b.size - a.size);
  return candidates[0]?.path ?? null;
}

async function installWhisperRuntimeFromBundle(managedDir: string): Promise<string | null> {
  const bundledDir = getBundledWhisperRuntimeDir();
  if (!bundledDir || !fs.existsSync(bundledDir)) return null;
  await copyDirectoryContents(bundledDir, managedDir);
  const target = getManagedWhisperCliPath();
  return isUsableWhisperCliPath(target) ? target : null;
}

async function installWhisperRuntimeFromWindowsRelease(managedDir: string): Promise<string> {
  const asset = process.arch === 'ia32' ? 'whisper-bin-Win32.zip' : 'whisper-bin-x64.zip';
  const url = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_CPP_VERSION}/${asset}`;
  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lion-whisper-runtime-'));
  const zipPath = path.join(tmpDir, asset);
  const extractDir = path.join(tmpDir, 'extract');

  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status} ${errorText.slice(0, 200)}`);
    }
    await pipeline(Readable.fromWeb(response.body as never), fs.createWriteStream(zipPath));
    await fsPromises.mkdir(extractDir, { recursive: true });
    await execFileAsync('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Expand-Archive -LiteralPath ${JSON.stringify(zipPath)} -DestinationPath ${JSON.stringify(extractDir)} -Force`,
    ], { timeout: 120_000, maxBuffer: 2_000_000 });

    const cli = await findFileRecursive(extractDir, ['whisper-cli.exe', 'main.exe']);
    if (!cli) throw new Error('whisper-cli.exe nao encontrado no zip oficial.');
    await fsPromises.mkdir(managedDir, { recursive: true });
    await copyDirectoryContents(path.dirname(cli), managedDir);
    const target = getManagedWhisperCliPath();
    if (!isUsableWhisperCliPath(target)) {
      await fsPromises.copyFile(cli, target);
    }
    return target;
  } finally {
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function installWhisperRuntimeFromSource(managedDir: string): Promise<string> {
  const gitPath = await findPathCommand('git');
  const makePath = await findPathCommand('make');
  const cmakePath = await findPathCommand('cmake');
  const missingTools = [
    ['git', gitPath],
    ['make', makePath],
    ['cmake', cmakePath],
  ].filter(([, toolPath]) => !toolPath).map(([name]) => name);

  if (missingTools.length > 0) {
    throw new Error(
      [
        `Runtime whisper.cpp nao esta empacotado para ${process.platform}-${process.arch}.`,
        `Ferramentas ausentes para fallback de desenvolvimento: ${missingTools.join(', ')}.`,
        'Builds distribuidas devem incluir o binario em resources/whisper.cpp/<platform-arch>, assim o usuario final nao precisa instalar ferramentas de compilacao.',
      ].join(' '),
    );
  }

  const sourceRoot = path.join(getLionClawHome(), 'runtime', 'sources');
  const sourceDir = path.join(sourceRoot, `whisper.cpp-${WHISPER_CPP_VERSION}`);
  await fsPromises.mkdir(sourceRoot, { recursive: true });

  if (!fs.existsSync(sourceDir)) {
    await execFileAsync(gitPath as string, [
      'clone',
      '--depth',
      '1',
      '--branch',
      WHISPER_CPP_VERSION,
      'https://github.com/ggml-org/whisper.cpp.git',
      sourceDir,
    ], { timeout: 180_000, maxBuffer: 4_000_000 });
  }

  const jobs = Math.max(1, Math.min(os.cpus().length || 1, 8));
  await execFileAsync(cmakePath as string, [
    '-B',
    'build',
    '-DCMAKE_BUILD_TYPE=Release',
    '-DGGML_NATIVE=OFF',
  ], {
    cwd: sourceDir,
    timeout: 180_000,
    maxBuffer: 8_000_000,
  });
  await execFileAsync(cmakePath as string, [
    '--build',
    'build',
    '--config',
    'Release',
    '--parallel',
    String(jobs),
  ], {
    cwd: sourceDir,
    timeout: 600_000,
    maxBuffer: 8_000_000,
  });

  const cli = await findUsableWhisperCli(sourceDir);
  if (!cli) throw new Error('Build do whisper.cpp terminou sem encontrar whisper-cli/main.');
  await fsPromises.mkdir(managedDir, { recursive: true });
  const target = getManagedWhisperCliPath();
  await fsPromises.copyFile(cli, target);
  await fsPromises.chmod(target, 0o755).catch(() => undefined);
  return target;
}

export async function installLocalWhisperRuntime(): Promise<{
  installed: boolean;
  path: string;
  managedPath: string;
  alreadyInstalled: boolean;
  source: 'custom' | 'managed' | 'bundled' | 'download' | 'build' | 'path';
}> {
  const status = await getLocalWhisperRuntimeStatus();
  if (status.installed && status.path) {
    return {
      installed: true,
      path: status.path,
      managedPath: status.managedPath,
      alreadyInstalled: true,
      source: status.source ?? 'managed',
    };
  }

  const managedDir = getLocalWhisperRuntimeDir();
  const bundled = await installWhisperRuntimeFromBundle(managedDir);
  if (bundled) {
    return {
      installed: true,
      path: bundled,
      managedPath: status.managedPath,
      alreadyInstalled: false,
      source: 'bundled',
    };
  }

  const installedPath = process.platform === 'win32'
    ? await installWhisperRuntimeFromWindowsRelease(managedDir)
    : await installWhisperRuntimeFromSource(managedDir);

  return {
    installed: true,
    path: installedPath,
    managedPath: status.managedPath,
    alreadyInstalled: false,
    source: process.platform === 'win32' ? 'download' : 'build',
  };
}

export async function getLocalWhisperModelStatus(model: VoiceTranscriptionModel): Promise<{
  model: VoiceTranscriptionModel;
  local: boolean;
  installed: boolean;
  path?: string;
  sizeBytes?: number;
  downloadUrl?: string;
}> {
  const local = isLocalVoiceTranscriptionModel(model);
  if (!local) return { model, local: false, installed: false };

  const modelPath = getDefaultLocalWhisperModelPath(model);
  const downloadUrl = getLocalWhisperModelDownloadUrl(model) ?? undefined;
  try {
    const stat = await fsPromises.stat(modelPath);
    return {
      model,
      local: true,
      installed: stat.isFile() && stat.size > 0,
      path: modelPath,
      sizeBytes: stat.size,
      downloadUrl,
    };
  } catch {
    return {
      model,
      local: true,
      installed: false,
      path: modelPath,
      downloadUrl,
    };
  }
}

export async function downloadLocalWhisperModel(model: VoiceTranscriptionModel): Promise<{
  model: VoiceTranscriptionModel;
  path: string;
  sizeBytes: number;
  alreadyInstalled: boolean;
}> {
  if (!isLocalVoiceTranscriptionModel(model)) {
    throw new Error(`Modelo nao e local: ${model}`);
  }

  const downloadUrl = getLocalWhisperModelDownloadUrl(model);
  if (!downloadUrl) {
    throw new Error(`URL de download nao configurada para ${model}`);
  }

  const modelPath = getDefaultLocalWhisperModelPath(model);
  await fsPromises.mkdir(path.dirname(modelPath), { recursive: true });

  const existing = await getLocalWhisperModelStatus(model);
  if (existing.installed && existing.sizeBytes && existing.sizeBytes > 0) {
    return {
      model,
      path: modelPath,
      sizeBytes: existing.sizeBytes,
      alreadyInstalled: true,
    };
  }

  const partialPath = `${modelPath}.part`;
  await fsPromises.rm(partialPath, { force: true }).catch(() => undefined);

  logger.info({ model, modelPath, downloadUrl }, 'Downloading local Whisper model');
  const response = await fetch(downloadUrl);
  if (!response.ok || !response.body) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Download do modelo Whisper falhou: HTTP ${response.status} ${errorText.slice(0, 200)}`);
  }

  const fileStream = fs.createWriteStream(partialPath);
  await pipeline(Readable.fromWeb(response.body as never), fileStream);
  await fsPromises.rename(partialPath, modelPath);

  const stat = await fsPromises.stat(modelPath);
  logger.info({ model, modelPath, sizeBytes: stat.size }, 'Local Whisper model downloaded');
  return {
    model,
    path: modelPath,
    sizeBytes: stat.size,
    alreadyInstalled: false,
  };
}

async function transcribeWithLocalWhisper(
  audioBuffer: Buffer,
  opts: { format: AudioFormat; filename: string },
  model: VoiceTranscriptionModel,
): Promise<string> {
  const modelPath = getLocalWhisperModelPath(model);
  if (!fs.existsSync(modelPath)) {
    throw new Error(
      `Modelo Whisper local nao encontrado: ${modelPath}. Nenhum download automatico foi feito; selecione um modelo local depois de baixa-lo para ~/.lionclaw/models/whisper.`,
    );
  }

  const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lion-voice-stt-'));
  const inputPath = path.join(tmpDir, `input.${opts.format}`);
  const wavPath = path.join(tmpDir, 'input.wav');

  try {
    await fsPromises.writeFile(inputPath, audioBuffer);
    const ffmpegPath = await resolveFfmpegPath();
    if (!fs.existsSync(ffmpegPath) && path.isAbsolute(ffmpegPath)) {
      throw new Error(
        `ffmpeg nao instalado: ${ffmpegPath}. Empacote ffmpeg em resources/ffmpeg/<platform-arch> ou configure voice_local_ffmpeg_path.`,
      );
    }
    await execFileAsync(
      ffmpegPath,
      ['-y', '-i', inputPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
      { timeout: 60_000, maxBuffer: 2_000_000 },
    );

    const whisperCliPath = await resolveWhisperCliPath();
    if (!fs.existsSync(whisperCliPath) && path.isAbsolute(whisperCliPath)) {
      throw new Error(
        `Runtime whisper.cpp nao instalado: ${whisperCliPath}. Use "Instalar runtime" nas configuracoes de transcricao local.`,
      );
    }
    const { stdout } = await execFileAsync(
      whisperCliPath,
      ['-m', modelPath, '-f', wavPath, '-l', 'pt', '-nt'],
      { timeout: 120_000, maxBuffer: 4_000_000 },
    );
    const text = cleanWhisperCppOutput(stdout);
    logger.info({ model, modelPath, textLength: text.length }, 'Local Whisper transcription complete');
    return text;
  } catch (err) {
    const message = formatExecFileError(err);
    logger.error({ err: message, model, modelPath }, 'Local Whisper STT failed');
    throw new Error(`Local Whisper STT failed: ${message}`);
  } finally {
    await fsPromises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function cleanWhisperCppOutput(stdout: string): string {
  return stdout
    .split('\n')
    .map((line) => line.replace(/^\s*\[[\d:.,\s>-]+\]\s*/g, '').trim())
    .filter((line) => line && !line.startsWith('whisper_') && !line.startsWith('system_info:'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatExecFileError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const error = err as Error & {
    code?: string | number;
    signal?: string;
    stdout?: string;
    stderr?: string;
  };
  const details = [
    error.message,
    error.code !== undefined ? `code=${error.code}` : '',
    error.signal ? `signal=${error.signal}` : '',
    error.stderr?.trim() ? `stderr=${error.stderr.trim().slice(0, 1200)}` : '',
    error.stdout?.trim() ? `stdout=${error.stdout.trim().slice(0, 1200)}` : '',
  ].filter(Boolean);
  return details.join(' | ');
}

export const __voiceEngineInternal = {
  getVoiceTranscriptionModel,
  getLocalWhisperModelPath,
  getDefaultLocalWhisperModelPath,
  getManagedWhisperCliPath,
  getManagedFfmpegPath,
  cleanWhisperCppOutput,
  formatExecFileError,
};

export async function generateSpeech(
  text: string,
  voiceId?: string,
  outputFormat?: 'mp3' | 'opus',
): Promise<{ base64: string; format: 'mp3' | 'opus' }> {
  const apiKey = await getSecret('ELEVENLABS_API_KEY');
  if (!apiKey) throw new Error('ELEVENLABS_API_KEY nao configurada. Configure no Vault.');

  const explicitVoice = typeof voiceId === 'string' ? voiceId.trim() : '';
  const configuredVoice = (getSetting('voice_id') || '').trim();
  const selectedVoice = explicitVoice || configuredVoice || DEFAULT_ELEVENLABS_VOICE_ID;
  const format = outputFormat || 'mp3';

  const formatParam = format === 'opus' ? 'opus_48000_64' : 'mp3_44100_128';

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${selectedVoice}?output_format=${formatParam}`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        model_id: 'eleven_multilingual_v2',
      }),
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    logger.error({ status: response.status, errorText }, 'ElevenLabs TTS failed');
    throw new Error(`ElevenLabs TTS failed: ${response.status} ${response.statusText}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  return { base64: buffer.toString('base64'), format };
}
