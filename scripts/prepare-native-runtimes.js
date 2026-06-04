#!/usr/bin/env node

const fs = require('fs');
const fsPromises = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  FFMPEG_NPM_PACKAGES,
  ROOT_DIR,
  WHISPER_CPP_VERSION,
  assertKnownTargets,
  currentTarget,
  envOverrideName,
  executableName,
  normalizeTarget,
  runtimeBinaryPath,
  runtimeDir,
} = require('./native-runtime-targets');

const MIN_WHISPER_CLI_BYTES = 100_000;

function parseArgs() {
  const args = process.argv.slice(2);
  const options = { target: 'current', component: 'all' };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--target') options.target = args[++i] || options.target;
    if (arg === '--component') options.component = args[++i] || options.component;
  }
  return options;
}

function componentsFromOption(component) {
  if (component === 'all') return ['whisper', 'ffmpeg'];
  return component.split(',').map((item) => item.trim()).filter(Boolean);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || ROOT_DIR,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    shell: false,
  });
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
    throw new Error(`Command failed: ${command} ${args.join(' ')}${output ? `\n${output}` : ''}`);
  }
  return result.stdout || '';
}

function commandExists(command) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [command], { encoding: 'utf8', stdio: 'pipe' })
    : spawnSync('sh', ['-lc', `command -v ${command}`], { encoding: 'utf8', stdio: 'pipe' });
  return probe.status === 0 && !!probe.stdout.trim();
}

async function copyExecutable(source, destination, target) {
  await fsPromises.mkdir(path.dirname(destination), { recursive: true });
  await fsPromises.copyFile(source, destination);
  if (!target.startsWith('win32-')) {
    await fsPromises.chmod(destination, 0o755).catch(() => undefined);
  }
}

async function copyFromOverride(component, target) {
  const envName = envOverrideName(component, target);
  const override = process.env[envName];
  if (!override) return false;

  const stat = await fsPromises.stat(override);
  const source = stat.isDirectory()
    ? path.join(override, executableName(component, target))
    : override;
  await copyExecutable(source, runtimeBinaryPath(component, target), target);
  console.log(`[native-runtime] ${component} ${target}: copied from ${envName}`);
  return true;
}

async function fetchToFile(url, destination) {
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Download failed: ${url} HTTP ${response.status} ${detail.slice(0, 200)}`);
  }
  await fsPromises.mkdir(path.dirname(destination), { recursive: true });
  const file = fs.createWriteStream(destination);
  await new Promise((resolve, reject) => {
    const reader = response.body.getReader();
    function pump() {
      reader.read().then(({ done, value }) => {
        if (done) {
          file.end(resolve);
          return;
        }
        file.write(Buffer.from(value), pump);
      }).catch(reject);
    }
    pump();
  });
}

function extractZip(zipPath, destination) {
  fs.mkdirSync(destination, { recursive: true });
  if (process.platform === 'win32') {
    run('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Expand-Archive -LiteralPath ${JSON.stringify(zipPath)} -DestinationPath ${JSON.stringify(destination)} -Force`,
    ]);
    return;
  }
  if (commandExists('python3')) {
    run('python3', ['-m', 'zipfile', '-e', zipPath, destination]);
    return;
  }
  if (commandExists('unzip')) {
    run('unzip', ['-q', zipPath, '-d', destination]);
    return;
  }
  run('tar', ['-xf', zipPath, '-C', destination]);
}

function extractTgz(tgzPath, destination) {
  fs.mkdirSync(destination, { recursive: true });
  run('tar', ['-xzf', tgzPath, '-C', destination]);
}

async function findFile(root, names) {
  let entries;
  try {
    entries = await fsPromises.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && names.includes(entry.name)) return full;
    if (entry.isDirectory()) {
      const found = await findFile(full, names);
      if (found) return found;
    }
  }
  return null;
}

async function findUsableWhisperCli(sourceDir, target) {
  const preferred = path.join(sourceDir, 'build', 'bin', executableName('whisper', target));
  if (fs.existsSync(preferred) && fs.statSync(preferred).size >= MIN_WHISPER_CLI_BYTES) {
    return preferred;
  }

  const found = [];
  async function visit(dir) {
    let entries;
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && entry.name === executableName('whisper', target)) {
        const stat = await fsPromises.stat(full).catch(() => null);
        if (stat && stat.size >= MIN_WHISPER_CLI_BYTES) found.push({ path: full, size: stat.size });
      }
    }
  }

  await visit(sourceDir);
  found.sort((a, b) => b.size - a.size);
  return found[0]?.path ?? null;
}

async function prepareWindowsWhisper(target) {
  const asset = target === 'win32-ia32' ? 'whisper-bin-Win32.zip' : 'whisper-bin-x64.zip';
  const url = `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_CPP_VERSION}/${asset}`;
  const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lion-whisper-runtime-'));
  const zipPath = path.join(tempDir, asset);
  const extractDir = path.join(tempDir, 'extract');
  try {
    console.log(`[native-runtime] whisper ${target}: downloading ${asset}`);
    await fetchToFile(url, zipPath);
    extractZip(zipPath, extractDir);
    const cli = await findFile(extractDir, ['whisper-cli.exe', 'main.exe']);
    if (!cli) throw new Error(`whisper-cli.exe not found in ${asset}`);
    await copyExecutable(cli, runtimeBinaryPath('whisper', target), target);
  } finally {
    await fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function assertCanBuildWhisper(target) {
  if (target !== currentTarget()) {
    throw new Error(
      [
        `whisper ${target} must be prepared on a ${target} machine, or copied with ${envOverrideName('whisper', target)}.`,
        'This avoids shipping a Linux-built binary as if it were a Mac/Windows runtime.',
      ].join(' '),
    );
  }
  const missing = ['git', 'cmake'].filter((command) => !commandExists(command));
  if (missing.length > 0) {
    throw new Error(
      [
        `Cannot build whisper ${target}; missing ${missing.join(', ')}.`,
        `Install the tools for this build machine or provide ${envOverrideName('whisper', target)}=/path/to/${executableName('whisper', target)}.`,
      ].join(' '),
    );
  }
}

async function prepareBuiltWhisper(target) {
  assertCanBuildWhisper(target);
  const sourceRoot = path.join(ROOT_DIR, '.cache', 'native-runtimes');
  const sourceDir = path.join(sourceRoot, `whisper.cpp-${WHISPER_CPP_VERSION}-${target}`);
  await fsPromises.mkdir(sourceRoot, { recursive: true });

  if (!fs.existsSync(sourceDir)) {
    run('git', [
      'clone',
      '--depth',
      '1',
      '--branch',
      WHISPER_CPP_VERSION,
      'https://github.com/ggml-org/whisper.cpp.git',
      sourceDir,
    ]);
  }

  const jobs = String(Math.max(1, Math.min(os.cpus().length || 1, 8)));
  run('cmake', ['-B', 'build', '-DCMAKE_BUILD_TYPE=Release', '-DGGML_NATIVE=OFF'], { cwd: sourceDir });
  run('cmake', ['--build', 'build', '--config', 'Release', '--parallel', jobs], { cwd: sourceDir });

  const cli = await findUsableWhisperCli(sourceDir, target);
  if (!cli) throw new Error(`whisper-cli not found after build for ${target}`);
  await copyExecutable(cli, runtimeBinaryPath('whisper', target), target);
}

async function prepareWhisper(target) {
  const destination = runtimeBinaryPath('whisper', target);
  if (fs.existsSync(destination)) {
    console.log(`[native-runtime] whisper ${target}: already present`);
    return;
  }
  if (await copyFromOverride('whisper', target)) return;
  if (target.startsWith('win32-')) {
    await prepareWindowsWhisper(target);
    return;
  }
  await prepareBuiltWhisper(target);
}

async function prepareFfmpeg(target) {
  const destination = runtimeBinaryPath('ffmpeg', target);
  if (fs.existsSync(destination)) {
    console.log(`[native-runtime] ffmpeg ${target}: already present`);
    return;
  }
  if (await copyFromOverride('ffmpeg', target)) return;

  const spec = FFMPEG_NPM_PACKAGES[target];
  if (!spec) throw new Error(`No ffmpeg package configured for ${target}`);

  const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'lion-ffmpeg-runtime-'));
  try {
    console.log(`[native-runtime] ffmpeg ${target}: downloading ${spec}`);
    const stdout = run('npm', ['pack', spec, '--pack-destination', tempDir], { capture: true });
    const tgz = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!tgz) throw new Error(`npm pack did not return an archive for ${spec}`);
    const archivePath = path.join(tempDir, tgz);
    const extractDir = path.join(tempDir, 'extract');
    extractTgz(archivePath, extractDir);
    const ffmpeg = await findFile(extractDir, [executableName('ffmpeg', target)]);
    if (!ffmpeg) throw new Error(`ffmpeg binary not found in ${spec}`);
    await copyExecutable(ffmpeg, destination, target);
  } finally {
    await fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main() {
  const options = parseArgs();
  const targets = normalizeTarget(options.target);
  const components = componentsFromOption(options.component);
  assertKnownTargets(targets);

  for (const target of targets) {
    await fsPromises.mkdir(runtimeDir('whisper', target), { recursive: true });
    await fsPromises.mkdir(runtimeDir('ffmpeg', target), { recursive: true });
    for (const component of components) {
      if (component === 'whisper') await prepareWhisper(target);
      else if (component === 'ffmpeg') await prepareFfmpeg(target);
      else throw new Error(`Unknown component: ${component}`);
    }
  }
}

main().catch((error) => {
  console.error(`[native-runtime] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
