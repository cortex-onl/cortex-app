import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const web = new URL('../web/', import.meta.url);
const replay = new URL('../../../site/demo/', import.meta.url);
const source = (dir, file) => readFileSync(new URL(file, dir), 'utf8');

test('the web manifest declares the standalone app, house colors and maskable PNG sizes', () => {
  assert.match(source(web, 'index.html'), /rel="manifest" href="\/manifest\.webmanifest"/);
  const manifest = JSON.parse(source(web, 'manifest.webmanifest'));
  assert.equal(manifest.name, 'Cortex');
  assert.equal(manifest.short_name, 'Cortex');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  const dark = source(web, 'tokens.css').match(/\[data-theme="dark"\]\s*\{([^}]+)\}/)[1];
  const background = dark.match(/--bg:\s*(#[\da-f]{6});/i)[1];
  assert.equal(manifest.theme_color, background);
  assert.equal(manifest.background_color, background);
  for (const size of [192, 512]) {
    const icon = manifest.icons.find((candidate) => candidate.sizes === `${size}x${size}`);
    assert.ok(icon, `missing ${size}x${size} icon`);
    assert.equal(icon.type, 'image/png');
    assert.deepEqual(icon.purpose.split(/\s+/).sort(), ['any', 'maskable']);
    assert.match(icon.src, /^\/[\w-]+\.png$/);
    const image = readFileSync(new URL(icon.src.slice(1), web));
    assert.equal(image.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(image.subarray(12, 16).toString(), 'IHDR');
    assert.equal(image.readUInt32BE(16), size);
    assert.equal(image.readUInt32BE(20), size);
  }
});

test('only the secure host app registers the service worker, including before pairing', async () => {
  const html = source(replay, 'index.html');
  assert.match(html, /src="demo\.js"[\s\S]*src="app\.js"/);
  assert.doesNotMatch(html, /rel="manifest"/);
  assert.equal(existsSync(new URL('sw.js', replay)), false);

  for (const [dir, isSecureContext, expected] of [[web, true, 1], [web, false, 0], [replay, true, 0]]) {
    const registrations = [];
    const element = () => ({
      nodeType: 1, classList: { toggle() {} }, setAttribute() {}, addEventListener() {}, append() {}, replaceChildren() {},
    });
    const context = {
      window: { isSecureContext, fetch: () => assert.fail('unexpected network call') },
      navigator: { serviceWorker: { register: (path, { type }) => {
        registrations.push([path, type]);
        return Promise.resolve();
      } } },
      document: {
        documentElement: { dataset: {} }, getElementById: element, createElement: element, createTextNode: element,
      },
      location: new URL(dir === replay ? 'https://example.invalid/demo/#/other' : 'https://example.invalid/'),
      localStorage: { getItem() {}, setItem() {} },
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
      TextEncoder, Headers, Response, URL, AbortController,
    };
    if (dir === replay) {
      runInNewContext(source(replay, 'recording.js'), context);
      runInNewContext(source(replay, 'demo.js'), context);
      context.fetch = (path, init) => path === '/v1/events' ? new Promise(() => {}) : context.window.fetch(path, init);
    } else {
      context.fetch = context.window.fetch;
    }
    await runInNewContext(source(dir, 'app.js'), context);
    assert.deepEqual(registrations, expected ? [['/sw.js', 'module']] : []);
  }
});
