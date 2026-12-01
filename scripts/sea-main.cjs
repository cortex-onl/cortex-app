// Load the same ES modules as the checkout from the executable's SEA assets.
const { registerHooks } = require('node:module');
const { getAsset } = require('node:sea');

const scheme = 'cortex-sea:';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(scheme)) return { url: specifier, shortCircuit: true };
    if (context.parentURL?.startsWith(scheme) && /^\.\.?\//.test(specifier)) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(scheme)) return nextLoad(url, context);
    const key = new URL(url).pathname.slice(1);
    if (!key.startsWith('src/')) throw new Error(`Invalid Cortex module asset: ${key}`);
    return { format: 'module', source: getAsset(key, 'utf8'), shortCircuit: true };
  },
});

const workers = new Map([
  ['--cortex-checkpoint-restore', 'cortex-sea:/src/checkpoint-restore.js'],
  ['--cortex-terminal-worker', 'cortex-sea:/src/terminal-worker.js'],
]);
const worker = workers.get(process.argv[2]);
if (worker) process.argv.splice(2, 1);
import(worker || 'cortex-sea:/src/cli.js').catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
