#!/usr/bin/env node

const fs = require('fs');
const {
  TARGETS,
  assertKnownTargets,
  envOverrideName,
  normalizeTarget,
  runtimeBinaryPath,
} = require('./native-runtime-targets');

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

function main() {
  const options = parseArgs();
  const targets = normalizeTarget(options.target);
  const components = componentsFromOption(options.component);
  assertKnownTargets(targets);

  const missing = [];
  for (const target of targets) {
    for (const component of components) {
      const binaryPath = runtimeBinaryPath(component, target);
      if (!fs.existsSync(binaryPath) || fs.statSync(binaryPath).size === 0) {
        missing.push({ component, target, binaryPath });
      }
    }
  }

  if (missing.length > 0) {
    console.error('[native-runtime] Missing packaged native runtimes:');
    for (const item of missing) {
      console.error(`- ${item.component} ${item.target}: ${item.binaryPath}`);
      console.error(`  prepare with: ${envOverrideName(item.component, item.target)}=/path/to/binary npm run prepare:runtimes -- --target ${item.target} --component ${item.component}`);
    }
    console.error(`[native-runtime] Supported targets: ${TARGETS.join(', ')}`);
    process.exit(1);
  }

  console.log(`[native-runtime] OK: ${components.join(', ')} for ${targets.join(', ')}`);
}

try {
  main();
} catch (error) {
  console.error(`[native-runtime] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
