import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkPublish } from '../../../scripts/publish-guard.mjs';

test('the real site passes the publish guard and lists screenshots for review', () => {
  const result = checkPublish(fileURLToPath(new URL('../../../site/', import.meta.url)));
  assert.ok(result.texts >= 18);
  assert.ok(result.images.includes('shots/ios-approval.png'));
});

test('the publish guard refuses each private string shape in any text file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cortex-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases = [
    ['/Users/fixture/repo', 'home folder path'],
    ['/HOME/fixture/repo', 'home folder path'],
    ['c:\\uSeRs\\fixture\\repo', 'home folder path'],
    ['/private/tmp/cx-demo-other/repo', 'private path'],
    ['/private/tmp/cx-demo/../repo', 'private path'],
    ['172.16.0.4', 'private network address'],
    ['172.31.255.254', 'private network address'],
    ['192.168.1.1', 'private network address'],
    ['10.1.1.1', 'private network address'],
    ['100.100.0.2', 'private network address'],
    ['AKIA' + '0'.repeat(16), 'secret-shaped string'],
    ['github_pat_' + 'X'.repeat(40), 'secret-shaped string'],
    ['ghp_' + 'X'.repeat(30), 'secret-shaped string'],
    ['sk-' + 'X'.repeat(30), 'secret-shaped string'],
    ['ASIA' + '0'.repeat(16), 'secret-shaped string'],
    ['ghs_' + 'X'.repeat(30), 'secret-shaped string'],
    ['glpat-' + 'X'.repeat(20), 'secret-shaped string'],
    ['npm_' + 'X'.repeat(36), 'secret-shaped string'],
    ['hf_' + 'X'.repeat(34), 'secret-shaped string'],
    ['tskey-auth-' + 'X'.repeat(20), 'secret-shaped string'],
    ['xoxb-' + '1'.repeat(12), 'secret-shaped string'],
    ['AIza' + 'X'.repeat(35), 'secret-shaped string'],
    ['eyJ' + 'X'.repeat(20) + '.eyJ' + 'X'.repeat(20) + '.sig', 'secret-shaped string'],
    // Joined at runtime so the egress scan that reads this tree sees no whole key shape; the values are unchanged.
    ['-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', 'private key header'],
    ['-----BEGIN ' + 'PRIVATE KEY-----', 'private key header'],
    ['router.LAN', 'local network name'],
    ['test-box.Local', 'local network name'],
    ['api_key = "fixture"', 'API key assignment'],
    ['fixture@example.invalid', 'email address'],
  ];
  const planted = join(dir, 'planted.env');
  for (const [value, reason] of cases) {
    writeFileSync(planted, value);
    assert.throws(() => checkPublish(dir), (err) => {
      assert.ok(err.message.includes(`planted.env:1: ${reason}`));
      assert.ok(!err.message.includes(value), 'the guard does not echo the matched value');
      return true;
    });
  }
  writeFileSync(planted, '/private/tmp/cx-demo/greeter 172.15.0.1 172.32.0.1\n');
  assert.deepEqual(checkPublish(dir), { texts: 1, images: [] });
  mkdirSync(join(dir, 'shots'));
  writeFileSync(join(dir, 'shots', 'not-a-png.png'), Buffer.from([0, 1, 2]));
  assert.throws(() => checkPublish(dir), /shots\/not-a-png\.png: binary file/);
});
