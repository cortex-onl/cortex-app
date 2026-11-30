import { existsSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import * as sea from 'node:sea';
import { fileURLToPath } from 'node:url';
import { llmsTxt, openapi } from './docs.js';

// The guide includes the address used by the request, even when packaged.
export const GUIDE_BASE = 'http://cortex-sea-base.invalid';
const SEA = sea.isSea();
const assets = SEA ? new Set(sea.getAssetKeys()) : null;
const web = SEA ? null : fileURLToPath(new URL('../web', import.meta.url));

export function readWebAsset(relativePath) {
  if (SEA) {
    const key = `web/${relativePath.split(sep).join('/')}`;
    return assets.has(key) ? Buffer.from(sea.getAsset(key)) : null;
  }
  const file = join(web, relativePath);
  return file.startsWith(web) && existsSync(file) ? readFileSync(file) : null;
}

export function hostGuide(base) {
  return SEA ? sea.getAsset('docs/llms.txt', 'utf8').replaceAll(GUIDE_BASE, () => base) : llmsTxt(base);
}

export function hostOpenapi() {
  return SEA ? JSON.parse(sea.getAsset('docs/openapi.json', 'utf8')) : openapi();
}
