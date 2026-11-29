#!/usr/bin/env node
// Screenshots of the web client at real device sizes, through Chrome's own
// debugging protocol. No dependencies. Headless, so it never takes focus.
//
//   node scripts/shots.mjs <out-dir> <plan.json>
//
// plan.json: { "base": "http://127.0.0.1:7717", "token": "...", "shots": [
//   { "name": "phone-home", "path": "#/", "width": 390, "height": 844,
//     "scale": 2, "mobile": true, "theme": "light", "eval": "js to run first",
//     "wait": 800 } ] }
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [outDir, planPath] = process.argv.slice(2);
if (!outDir || !planPath) {
  console.error('usage: node scripts/shots.mjs <out-dir> <plan.json>');
  process.exit(2);
}
const plan = JSON.parse(readFileSync(planPath, 'utf8'));
mkdirSync(outDir, { recursive: true });

const candidates = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);
const chromeBin = candidates.find((p) => existsSync(p));
if (!chromeBin) { console.error('No Chrome found. Set CHROME_BIN.'); process.exit(2); }

const profile = mkdtempSync(join(tmpdir(), 'cortex-shots-'));
const chrome = spawn(chromeBin, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

const wsUrl = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('Chrome did not start')), 20000);
  chrome.stderr.on('data', (d) => {
    buf += d;
    const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});

const ws = new WebSocket(wsUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 1;
const waiting = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && waiting.has(msg.id)) {
    const { resolve, reject } = waiting.get(msg.id);
    waiting.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  }
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const page = (method, params) => send(method, params, sessionId);
await page('Page.enable');
await page('Runtime.enable');

// Sign in once: the client reads the token from the fragment and keeps it.
if (plan.token) {
  await page('Page.navigate', { url: `${plan.base}/#token=${plan.token}` });
  await sleep(1200);
}

for (const shot of plan.shots) {
  await page('Emulation.setDeviceMetricsOverride', {
    width: shot.width, height: shot.height,
    deviceScaleFactor: shot.scale || 2, mobile: Boolean(shot.mobile),
  });
  await page('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: shot.scheme || 'light' }],
  });
  await page('Page.navigate', { url: 'about:blank' });
  await page('Page.navigate', { url: `${plan.base}/${shot.path || ''}` });
  await sleep(shot.wait || 1200);
  if (shot.theme) {
    await page('Runtime.evaluate', {
      expression: `localStorage.setItem('cortex.theme', ${JSON.stringify(shot.theme)}); document.documentElement.dataset.theme = ${JSON.stringify(shot.theme)};`,
    });
  }
  if (shot.eval) {
    await page('Runtime.evaluate', { expression: shot.eval, awaitPromise: true });
    await sleep(shot.after || 600);
  }
  const overflow = await page('Runtime.evaluate', {
    expression: 'document.documentElement.scrollWidth - document.documentElement.clientWidth',
    returnByValue: true,
  });
  const { data } = await page('Page.captureScreenshot', { format: 'png' });
  const file = join(outDir, `${shot.name}.png`);
  writeFileSync(file, Buffer.from(data, 'base64'));
  console.log(`${shot.name}\t${shot.width}x${shot.height}\tsideways overflow ${overflow.result.value}px\t${file}`);
}

ws.close();
chrome.kill();
