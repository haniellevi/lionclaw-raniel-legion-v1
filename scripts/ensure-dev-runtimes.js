#!/usr/bin/env node

const fs = require('fs');
const { spawnSync } = require('child_process');
const {
  currentTarget,
  envOverrideName,
  executableName,
  runtimeBinaryPath,
} = require('./native-runtime-targets');

function run(command, args) {
  return spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    stdio: 'inherit',
    shell: false,
  }).status === 0;
}

function commandExists(command) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [command], { encoding: 'utf8', stdio: 'pipe' })
    : spawnSync('sh', ['-lc', `command -v ${command}`], { encoding: 'utf8', stdio: 'pipe' });
  return probe.status === 0 && !!probe.stdout.trim();
}

function installHint() {
  if (process.platform === 'darwin') return 'brew install cmake';
  if (process.platform === 'linux') return 'sudo apt install -y git cmake build-essential';
  return 'use the Windows runtime downloaded by prepare:runtimes, or set the override env var shown below';
}

function main() {
  const target = currentTarget();
  const ffmpegPath = runtimeBinaryPath('ffmpeg', target);
  const whisperPath = runtimeBinaryPath('whisper', target);

  if (!fs.existsSync(ffmpegPath)) {
    console.log(`[native-runtime] preparing ffmpeg for ${target}`);
    if (!run('node', ['scripts/prepare-native-runtimes.js', '--target', target, '--component', 'ffmpeg'])) {
      console.warn('[native-runtime] ffmpeg was not prepared; audio conversion may use PATH fallback.');
    }
  }

  if (fs.existsSync(whisperPath)) return;

  const canBuildWhisper = process.platform === 'win32' || (
    commandExists('git') && commandExists('cmake')
  );
  if (canBuildWhisper) {
    console.log(`[native-runtime] whisper runtime is not prepared yet for ${target}.`);
    console.log('[native-runtime] Local Whisper will be prepared when you click "Instalar runtime", or run:');
    console.log(`  npm run setup:voice-local`);
    return;
  }

  console.log(`[native-runtime] Local Whisper runtime is not ready for ${target}.`);
  console.log(`[native-runtime] To use local transcription on this dev machine, run: ${installHint()}`);
  console.log(`[native-runtime] Or provide a binary with ${envOverrideName('whisper', target)}=/path/to/${executableName('whisper', target)} npm run setup:voice-local`);
}

main();
