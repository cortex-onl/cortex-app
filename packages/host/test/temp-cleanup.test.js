import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { once } from 'node:events';

const helper = new URL('./temp-cleanup.js', import.meta.url).href;

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  // Bounded: a regression in the helper must fail this test, not hang the run.
  test(`a test file's temporary folder is removed when ${signal} stops its process`, { timeout: 10000 }, async (t) => {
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
    // Whatever happens below, this test's own child is stopped and reaped before the test ends.
    const reaped = once(child, 'exit');
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await reaped; });
    let out = '';
    child.stdout.setEncoding('utf8');
    const dir = await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('\n')) resolve(out.trim()); });
      child.once('exit', () => reject(new Error(`child exited before it made its folder: ${out}`)));
    });
    assert.equal(existsSync(dir), true);
    child.kill(signal);
    const [code, received] = await reaped;
    assert.equal(code, null);
    assert.equal(received, signal);
    assert.equal(existsSync(dir), false, `${dir} was left behind after ${signal}`);
  });
}

test('a fixture holding a read-only folder is still removed at exit', { skip: process.getuid?.() === 0 ? 'root ignores folder permissions' : false, timeout: 10000 }, async (t) => {
  const script = `
    import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { removeOnExit } from ${JSON.stringify(helper)};
    const dir = mkdtempSync(join(tmpdir(), 'cortex-cleanup-test-'));
    removeOnExit([dir]);
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'file.txt'), 'x');
    chmodSync(locked, 0o500);
    process.stdout.write(dir + '\\n');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const reaped = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await reaped; });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const [code] = await reaped;
  const dir = out.trim();
  assert.equal(code, 0, err);
  assert.ok(dir.includes('cortex-cleanup-test-'), `no folder reported: ${out}`);
  assert.equal(existsSync(dir), false, `${dir} was left behind: ${err}`);
  assert.equal(err, '');
});
