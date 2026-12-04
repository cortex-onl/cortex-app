import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file) => readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');

test('Android advertises the pairing scheme and permits cleartext only at the platform limit', () => {
  const manifest = read('apps/android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:scheme="cortex" android:host="pair"/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android:usesCleartextTraffic="true"/);
  const config = read('apps/android/app/src/main/res/xml/network_security_config.xml');
  assert.match(config, /<base-config cleartextTrafficPermitted="true" \/>/);
  const notes = read('apps/android/NOTES.md');
  assert.match(notes, /network security configuration/);
  assert.match(notes, /`PairingInvite\.parseOrigin` is the gate/);
  const activity = android('MainActivity');
  const dialogStart = activity.indexOf('AlertDialog(');
  const confirm = activity.indexOf('confirmButton', dialogStart);
  const dialog = activity.slice(dialogStart, confirm);
  assert.ok(dialog.includes('cleartextWarning(invite.origin)'));
  assert.match(android('PairingInvite'), /This connection is not encrypted\. Cortex sends its device token to whatever answers at this address, including after this phone moves to another network, so use it only on a network you trust\./);
  assert.doesNotMatch(android('PairingInvite'), /works only on the local network/);
  const client = android('HostClient');
  const callAt = client.indexOf('private fun call');
  const opened = client.indexOf('openConnection', callAt);
  const gate = client.slice(callAt, opened);
  assert.match(gate, /parseOrigin/);
  assert.match(gate, /refusal/);
  const store = android('PairingStore');
  const loadAt = store.indexOf('fun load');
  const load = store.slice(loadAt, store.indexOf('fun save', loadAt));
  assert.match(load, /parseOrigin/);
  assert.match(load, /refusal/);
});

test('Android local-address pairing names each allowed range', () => {
  const rule = android('PairingInvite');
  for (const name of [
    'loopback',
    '127/8',
    '::1',
    '10/8',
    '172.16/12',
    '192.168/16',
    '169.254/16',
    'fe80::/10',
    'fc00::/7',
    '100.64/10',
    '.local',
    'name without a dot',
  ]) assert.ok(rule.includes(name), name);
  assert.match(rule, /if \(a == 127\) return true \/\/ loopback 127\/8/);
  assert.match(rule, /if \(a == 10\) return true \/\/ 10\/8/);
  assert.match(rule, /if \(a == 172 && b in 16\.\.31\) return true \/\/ 172\.16\/12/);
  assert.match(rule, /if \(a == 192 && b == 168\) return true \/\/ 192\.168\/16/);
  assert.match(rule, /if \(a == 169 && b == 254\) return true \/\/ 169\.254\/16/);
  assert.match(rule, /if \(a == 100 && b in 64\.\.127\) return true \/\/ 100\.64\/10/);
  assert.match(rule, /return true \/\/ loopback ::1/);
  assert.match(rule, /return true \/\/ fe80::\/10/);
  assert.match(rule, /return true \/\/ fc00::\/7/);
  assert.match(rule, /endsWith\("\.local"\)/);
  assert.match(rule, /'\.' !in name/);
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
  assert.match(readme, /uses HTTPS, or HTTP to an address written as local .* with a warning that the connection is not encrypted\./);
  assert.match(readme, /a saved HTTP pairing sends its token to whatever answers at that address, including on another network/);
  assert.doesNotMatch(readme, /works only on the local network/);
  assert.doesNotMatch(readme, /requires an HTTPS host/);
  const behind = read('docs/SUPERIORITY.md').split('## Behind today\n')[1].split('\n## ')[0];
  assert.match(behind, /\| 15 \| Android \|/);
  assert.match(behind, /uses HTTPS, or HTTP to an address written as local \(a loopback, private, link-local or shared-range IP, a `\.local` name or a name without a dot\), with a warning that the connection is not encrypted\. It judges an HTTP address as written, not where a name resolves, and a saved HTTP pairing sends its token to whatever answers at that address, including on another network\./);
  assert.match(behind, /await Android toolchain verification/);
  assert.doesNotMatch(read('docs/SUPERIORITY.md').split('## Behind today\n')[0], /\| 15 \| Android \|/);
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
