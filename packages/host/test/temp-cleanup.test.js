import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';

const helper = new URL('./temp-cleanup.js', import.meta.url).href;

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  test(`a test file's temporary folder is removed when ${signal} stops its process`, async () => {
    const script = `
      import { mkdtempSync } from 'node:fs';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      import { removeOnExit } from ${JSON.stringify(helper)};
      const dir = mkdtempSync(join(tmpdir(), 'cortex-cleanup-test-'));
      removeOnExit([dir]);
      process.stdout.write(dir + '\\n');
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    const dir = await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('\n')) resolve(out.trim()); });
      child.once('exit', () => reject(new Error(`child exited before it made its folder: ${out}`)));
    });
    assert.equal(existsSync(dir), true);
    const exited = once(child, 'exit');
    child.kill(signal);
    const [code, received] = await exited;
    assert.equal(code, null);
    assert.equal(received, signal);
    assert.equal(existsSync(dir), false, `${dir} was left behind after ${signal}`);
  });
}
