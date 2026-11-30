// Scan public text by content. Screenshot and icon pixels need a human review.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const refused = [
  [/\/(?:users|home)\/|\bc:\\users\\/i, 'home folder path'],
  [/\b[\w-]+\.(?:lan|local|internal)\b/i, 'local network name'],
  [/\.ts\.net\b|\b(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|192\.168|172\.(?:1[6-9]|2\d|3[01])|10\.\d+)\.\d+\.\d+\b/i, 'private network address'],
  [/\b(?:canon|scripts\/core|\.claude)\//, 'internal tooling path'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}\b/i, 'email address'],
  [/\b(?:sk[-_]|pk[-_]|ghp_|gho_|ghs_|ghu_|github_pat_|xai[-_]|glpat-|npm_|hf_|tskey-|xox[abposr]-)[A-Za-z0-9_-]{8,}|\bBearer [A-Za-z0-9_-]{24,}\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\./, 'secret-shaped string'],
  [/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/, 'private key header'],
  [/\bapi_key\s*=\s*["'][^"']+["']/i, 'API key assignment'],
  [/\u2014/, 'em dash'],
];
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const textDecoder = new TextDecoder('utf-8', { fatal: true });

// /private/tmp/cx-demo/ is the literal, public example folder in the recording.
function privatePath(line) {
  return [...line.matchAll(/\/private\//gi)].some(({ index }) => {
    const path = line.slice(index).split(/[\s"'<>]/, 1)[0];
    return !path.startsWith('/private/tmp/cx-demo/') || /(?:\/|\\)\.\.(?:\/|\\|$)/.test(path);
  });
}

export function checkPublish(site) {
  const images = [];
  const hits = [];
  let texts = 0;
  function scan(dir = '') {
    for (const entry of readdirSync(join(site, dir), { withFileTypes: true })) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { scan(path); continue; }
      if (!entry.isFile()) { hits.push(`${path}: expected a regular file`); continue; }
      const bytes = readFileSync(join(site, path));
      if (bytes.subarray(0, pngSignature.length).equals(pngSignature) && (/^shots\/.+\.png$/i.test(path) || path === 'icon.png')) {
        images.push(path);
        continue;
      }
      let text;
      try { text = textDecoder.decode(bytes); } catch { /* arbitrary binary data */ }
      if (text === undefined || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) {
        hits.push(`${path}: binary file outside the allowed PNGs`);
        continue;
      }
      texts++;
      for (const [index, line] of text.split('\n').entries()) {
        const location = `${path}:${index + 1}`;
        if (privatePath(line)) hits.push(`${location}: private path`);
        for (const [pattern, label] of refused) if (pattern.test(line)) hits.push(`${location}: ${label}`);
      }
    }
  }
  scan();
  if (hits.length) throw new Error(`site: publish guard refused ${hits.length} match(es)\n${hits.join('\n')}`);
  return { texts, images };
}
