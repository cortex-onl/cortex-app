import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUIDE_BASE } from '../packages/host/src/assets.js';
import { llmsTxt, openapi } from '../packages/host/src/docs.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const host = join(root, 'packages', 'host');

function run(bin, args, options) {
  const result = spawnSync(bin, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${bin} ${args[0]} failed (${result.signal || result.status}).`);
  return result.stdout;
}

function collectAssets(dir, prefix) {
  const assets = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const key = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(assets, collectAssets(path, key));
    else if (entry.isFile()) assets[key] = path;
  }
  return assets;
}

function build(output) {
  const help = run(process.execPath, ['--help'], { encoding: 'utf8' });
  const turnedOff = process.config.variables?.single_executable_application === false;
  if (turnedOff || !/^\s*--build-sea(?:[=\s]|$)/m.test(help)) {
    throw new Error(turnedOff
      ? `Node.js ${process.version} lacks --build-sea support: this build of Node.js has single executable applications turned off. Run this script with a Node.js 26 or later build that has them, such as the one from nodejs.org.`
      : `Node.js ${process.version} lacks --build-sea. Run this script with Node.js 26 or later that supports node --build-sea.`);
  }

  const { version } = JSON.parse(readFileSync(join(host, 'package.json'), 'utf8'));
  const binary = `cortex-host-${process.platform}-${process.arch}`;
  const tarball = `cortex-onl-host-${version}.tgz`;
  mkdirSync(output, { recursive: true });
  const stage = mkdtempSync(join(output, '.cortex-package-'));
  try {
    const guide = join(stage, 'llms.txt');
    const api = join(stage, 'openapi.json');
    writeFileSync(guide, llmsTxt(GUIDE_BASE));
    writeFileSync(api, JSON.stringify(openapi()));
    const config = join(stage, 'sea.json');
    writeFileSync(config, JSON.stringify({
      main: join(root, 'scripts', 'sea-main.cjs'),
      output: join(stage, binary),
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      assets: {
        ...collectAssets(join(host, 'src'), 'src'),
        ...collectAssets(join(host, 'web'), 'web'),
        'docs/llms.txt': guide,
        'docs/openapi.json': api,
      },
    }));
    run(process.execPath, ['--build-sea', config], { cwd: root, stdio: 'inherit' });
    run('npm', ['pack', '--offline', '--ignore-scripts', '--no-workspaces', '--no-update-notifier'], {
      cwd: host,
      env: { ...process.env, npm_config_pack_destination: stage, npm_config_cache: join(stage, 'npm-cache') },
      shell: process.platform === 'win32', // npm is a .cmd shim there. All arguments are fixed.
      stdio: 'inherit',
    });
    for (const name of [binary, tarball]) {
      const path = join(output, name);
      renameSync(join(stage, name), path);
      console.log(path);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--out-dir' || !args[1])) {
    throw new Error('Usage: node scripts/package.mjs [--out-dir DIRECTORY]');
  }
  build(args.length ? resolve(args[1]) : join(root, 'dist'));
} catch (err) {
  console.error(`package: ${err.message}`);
  process.exitCode = 1;
}
