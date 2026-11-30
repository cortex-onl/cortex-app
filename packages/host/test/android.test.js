import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file) => readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');

test('Android advertises the custom pairing scheme and disables cleartext traffic', () => {
  const manifest = read('apps/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:scheme="cortex" android:host="pair"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
});

test('the native Android SDK fallback names the APK and instrumentation build commands', () => {
  const notes = read('apps/android/NOTES.md');
  assert.match(notes, /JDK 17/);
  assert.match(notes, /SDK Platform 35/);
  assert.match(notes, /Gradle 8\.9/);
  assert.match(notes, /gradle --offline :app:assembleDebug/);
  assert.match(notes, /gradle --offline :app:connectedAndroidTest/);
  assert.match(notes, /device or emulator/);
});

test('Android install claims name the HTTPS Chrome path and the notification requirements', () => {
  for (const [file, pattern] of [
    ['README.md', /HTTPS in Chrome on Android, then use Chrome’s install option/],
    ['docs/CLAIMS.md', /standalone web app in Chrome on Android over HTTPS/],
    ['docs/SUPERIORITY.md', /Android \| Standalone web app in Chrome on Android over HTTPS/],
    ['site/index.html', /Standalone web app in Chrome on Android over HTTPS\./],
    ['site/index.md', /Standalone web app in Chrome on Android over HTTPS\./],
  ]) assert.match(read(file), pattern, file);
  assert.match(read('README.md'), /approval notifications require Web Push and Web Locks support, opt-in and notification permission/i);
});

test('Android pairing directions require a scanner that opens cortex links or manual paste', () => {
  const readme = read('README.md').split('## Android\n')[1].split('\n## ')[0];
  assert.match(readme, /scanner that opens `cortex:\/\/` links, or paste it into Cortex/);
  assert.doesNotMatch(readme, /app links/i);
  assert.match(readme, /native Android app requires an HTTPS host/);
});

const android = (file) => read(`apps/android/app/src/main/kotlin/onl/cortex/android/${file}.kt`);

test('Android approval cards present the working directory from the request', () => {
  assert.match(android('HostModels'), /class Approval[\s\S]+json\.text\("cwd"\)/);
  assert.match(android('MainActivity'), /Text\(approval\.cwd,/);
});

test('Android approval cards and submissions check the offered choices', () => {
  const activity = android('MainActivity');
  for (const decision of ['allow', 'deny']) {
    assert.ok(activity.includes(`if (approval.offers("${decision}"))`), decision);
  }
  assert.match(android('CortexModel'), /!approval\.offers\(decision\)\) return/);
  assert.match(android('HostClient'), /if \(!approval\.offers\(decision\)\) throw HostFailure/);
});

test('Android pairing passes the displayed invite to confirmation', () => {
  assert.match(android('MainActivity'), /onClick = \{ model\.pair\(invite\) \}/);
  assert.match(android('CortexModel'), /if \(invite !== displayed\) return/);
});

test('Android restores the encrypted pending link and updates the intent on new links', () => {
  const activity = android('MainActivity');
  const model = android('CortexModel');
  assert.match(activity, /setIntent\(intent\)\s+receive\(intent\)/);
  assert.match(model, /PairingInvite\.parse\(store\.unseal\(sealed\)\)/);
  assert.match(model, /savedState\.remove<String>\(PENDING_INVITE\)/);
});

test('Android reads responses through the byte cap and pages the event timeline', () => {
  const client = android('HostClient');
  assert.match(client, /inputStream\.use \{ JSONObject\(it\.readHostText\(\)\) \}/);
  assert.match(client, /errorStream\?\.use \{ it\.readHostText\(\) \}/);
  assert.match(android('EventTimeline'), /takeLast\(EVENT_PAGE_SIZE\)/);
  assert.match(android('CortexModel'), /events\(selected\.id, after\)\.endingAt\(through\)/);
  assert.match(android('MainActivity'), /onClick = model::openHistory/);
});
