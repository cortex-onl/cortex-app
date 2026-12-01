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

const entry = process.argv[1] === '--cortex-checkpoint-restore'
  ? 'cortex-sea:/src/checkpoint-restore.js'
  : process.argv[1] === '--cortex-terminal-worker'
    ? 'cortex-sea:/src/terminal-worker.js'
    : 'cortex-sea:/src/cli.js';
import(entry).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
