import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import * as sea from 'node:sea';
import { fileURLToPath } from 'node:url';
import { llmsTxt, openapi } from './docs.js';

// The guide includes the address used by the request, even when packaged.
export const GUIDE_BASE = 'http://cortex-sea-base.invalid';
const SEA = sea.isSea();
const assets = SEA ? new Set(sea.getAssetKeys()) : null;
const web = SEA ? null : fileURLToPath(new URL('../web', import.meta.url));

export function readContainedAsset(root, relativePath) {
  try {
    const base = realpathSync(root);
    const file = realpathSync(join(base, relativePath));
    if (!file.startsWith(base + sep)) return null;
    const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      if (!fstatSync(descriptor).isFile()) return null;
      return readFileSync(descriptor);
    } finally { closeSync(descriptor); }
  } catch {
    return null;
  }
}

export function readWebAsset(relativePath) {
  if (SEA) {
    const key = `web/${relativePath.split(sep).join('/')}`;
    return assets.has(key) ? Buffer.from(sea.getAsset(key)) : null;
  }
  return readContainedAsset(web, relativePath);
}

export function hostGuide(base) {
  return SEA ? sea.getAsset('docs/llms.txt', 'utf8').replaceAll(GUIDE_BASE, () => base) : llmsTxt(base);
}

export function hostOpenapi() {
  return SEA ? JSON.parse(sea.getAsset('docs/openapi.json', 'utf8')) : openapi({ live: true });
}
