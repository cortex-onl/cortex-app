import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUIDE_BASE } from '../packages/host/src/assets.js';
import { llmsTxt, openapi } from '../packages/host/src/docs.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const host = join(root, 'packages', 'host');
const releasePaths = [
  'scripts/sea-main.cjs',
  'packages/host/src',
  'packages/host/web',
  'packages/host/LICENSE',
  'packages/host/README.md',
  'packages/host/package.json',
];
const requiredFiles = ['scripts/sea-main.cjs', 'packages/host/LICENSE', 'packages/host/README.md', 'packages/host/package.json'];

function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${bin} ${args[0]} failed (${result.signal || result.status}).`);
  return result.stdout;
}

function gitEnvironment() {
  const path = (process.env.PATH || '/usr/bin:/bin').split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin';
  return {
    PATH: path, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '',
  };
}

export function releaseFiles(projectRoot = root) {
  const output = run('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'core.attributesFile=/dev/null', '-c', 'core.excludesFile=/dev/null',
    'ls-files', '-z', '--', ...releasePaths,
  ], { cwd: projectRoot, env: gitEnvironment(), encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
  const files = output.toString('utf8').split('\0').filter(Boolean).sort();
  for (const file of requiredFiles) {
    if (!files.includes(file)) throw new Error(`The tracked release file list is missing ${file}.`);
  }
  if (!files.some((file) => file.startsWith('packages/host/src/')) ||
      !files.some((file) => file.startsWith('packages/host/web/'))) {
    throw new Error('The tracked release file list needs host source and web assets.');
  }
  return files;
}

export function stageRelease(projectRoot, destination, files = releaseFiles(projectRoot)) {
  for (const file of files) {
    const source = join(projectRoot, ...file.split('/'));
    if (!lstatSync(source).isFile()) throw new Error(`Release input is not a regular file: ${file}`);
    const target = join(destination, ...file.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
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

export const binaryName = (platform = process.platform, arch = process.arch) =>
  `cortex-host-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`;

export function signBinary(binary, platform = process.platform, execute = run) {
  if (platform === 'darwin') execute('codesign', ['--sign', '-', binary], { stdio: 'inherit' });
}

export function publishOutput(stage, output) {
  renameSync(stage, output);
}

export function seaUnavailableReason() {
  const help = run(process.execPath, ['--help'], { encoding: 'utf8' });
  const guidance = 'Run this script with Node.js 26 or later that supports node --build-sea.';
  if (process.config.variables?.single_executable_application === false) {
    return `Node.js ${process.version} lacks --build-sea support: this build of Node.js has single executable applications turned off. Run this script with a Node.js 26 or later build that has them, such as the one from nodejs.org.`;
  }
  if (!/^\s*--build-sea(?:[=\s]|$)/m.test(help)) return `Node.js ${process.version} lacks --build-sea. ${guidance}`;
  if (!readFileSync(process.execPath).includes('NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0')) {
    return `Node.js ${process.version} lacks --build-sea support: the Node executable does not contain the SEA fuse. ${guidance}`;
  }
  return null;
}

function build(output) {
  const unavailable = seaUnavailableReason();
  if (unavailable) throw new Error(unavailable);

  const { version } = JSON.parse(readFileSync(join(host, 'package.json'), 'utf8'));
  const binary = binaryName();
  const tarball = `cortex-onl-host-${version}.tgz`;
  if (existsSync(output)) throw new Error(`The output directory already exists (${output}). Choose a new --out-dir or remove it first.`);
  mkdirSync(dirname(output), { recursive: true });
  const stage = mkdtempSync(join(dirname(output), `.${basename(output)}-package-`));
  try {
    const files = releaseFiles();
    const release = join(stage, 'release');
    stageRelease(root, release, files);
    const releaseHost = join(release, 'packages', 'host');
    const complete = join(stage, 'output');
    mkdirSync(complete);
    const guide = join(stage, 'llms.txt');
    const api = join(stage, 'openapi.json');
    writeFileSync(guide, llmsTxt(GUIDE_BASE));
    writeFileSync(api, JSON.stringify(openapi({ live: true })));
    const embedded = {
      ...collectAssets(join(releaseHost, 'src'), 'src'),
      ...collectAssets(join(releaseHost, 'web'), 'web'),
    };
    const expectedAssets = files.filter((file) => /^packages\/host\/(?:src|web)\//.test(file))
      .map((file) => file.slice('packages/host/'.length)).sort();
    if (JSON.stringify(Object.keys(embedded).sort()) !== JSON.stringify(expectedAssets)) {
      throw new Error('The embedded asset list does not match the tracked release files.');
    }
    const config = join(stage, 'sea.json');
    writeFileSync(config, JSON.stringify({
      main: join(release, 'scripts', 'sea-main.cjs'),
      output: join(complete, binary),
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      assets: {
        ...embedded,
        'docs/llms.txt': guide,
        'docs/openapi.json': api,
      },
    }));
    run(process.execPath, ['--build-sea', config], { cwd: root, stdio: 'inherit' });
    signBinary(join(complete, binary));
    run('npm', ['pack', '--offline', '--ignore-scripts', '--no-workspaces', '--no-update-notifier'], {
      cwd: releaseHost,
      env: { ...process.env, npm_config_pack_destination: complete, npm_config_cache: join(stage, 'npm-cache') },
      shell: process.platform === 'win32', // npm is a .cmd shim there. All arguments are fixed.
      stdio: 'inherit',
    });
    const names = readdirSync(complete).sort();
    if (JSON.stringify(names) !== JSON.stringify([binary, tarball].sort())) {
      throw new Error('The completed output set does not contain exactly the executable and npm tarball.');
    }
    publishOutput(complete, output);
    for (const name of names) console.log(join(output, name));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// Compare real paths: on macOS a temporary checkout under /var is really under /private/var.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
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
}
