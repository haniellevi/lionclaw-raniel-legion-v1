const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const WHISPER_CPP_VERSION = 'v1.8.4';

const TARGETS = [
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
  'win32-x64',
];

const FFMPEG_NPM_PACKAGES = {
  'linux-x64': '@ffmpeg-installer/linux-x64@4.1.0',
  'linux-arm64': '@ffmpeg-installer/linux-arm64@4.1.4',
  'darwin-x64': '@ffmpeg-installer/darwin-x64@4.1.0',
  'darwin-arm64': '@ffmpeg-installer/darwin-arm64@4.1.5',
  'win32-x64': '@ffmpeg-installer/win32-x64@4.1.0',
};

function currentTarget() {
  return `${process.platform}-${process.arch}`;
}

function normalizeTarget(input) {
  if (input === 'current') return [currentTarget()];
  if (input === 'all') return TARGETS;
  if (input === 'mac') return ['darwin-x64', 'darwin-arm64'];
  if (input === 'linux') return ['linux-x64', 'linux-arm64'];
  if (input === 'win' || input === 'windows') return ['win32-x64'];
  return input.split(',').map((target) => target.trim()).filter(Boolean);
}

function assertKnownTargets(targets) {
  const unknown = targets.filter((target) => !TARGETS.includes(target));
  if (unknown.length > 0) {
    throw new Error(`Unknown native runtime target(s): ${unknown.join(', ')}`);
  }
}

function executableName(component, target) {
  const isWindows = target.startsWith('win32-');
  if (component === 'whisper') return isWindows ? 'whisper-cli.exe' : 'whisper-cli';
  if (component === 'ffmpeg') return isWindows ? 'ffmpeg.exe' : 'ffmpeg';
  throw new Error(`Unknown component: ${component}`);
}

function runtimeDir(component, target) {
  const folder = component === 'whisper' ? 'whisper.cpp' : component;
  return path.join(ROOT_DIR, 'resources', folder, target);
}

function runtimeBinaryPath(component, target) {
  return path.join(runtimeDir(component, target), executableName(component, target));
}

function envOverrideName(component, target) {
  const normalized = target.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const prefix = component === 'whisper' ? 'LIONCLAW_WHISPER_RUNTIME' : 'LIONCLAW_FFMPEG_RUNTIME';
  return `${prefix}_${normalized}`;
}

module.exports = {
  FFMPEG_NPM_PACKAGES,
  ROOT_DIR,
  TARGETS,
  WHISPER_CPP_VERSION,
  assertKnownTargets,
  currentTarget,
  envOverrideName,
  executableName,
  normalizeTarget,
  runtimeBinaryPath,
  runtimeDir,
};
