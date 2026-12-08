// Puts the generated parts of the site in place: the browser client for the replay, the short agent
// guide, the tokens and the screenshots. It also writes the full host guide and OpenAPI document made from
// the one operations list to docs/generated/, outside the site: a running host serves its own copies.
//   node scripts/build-site.mjs
// The landing page is hand-written. Deploy the site/ folder as it is.
import { copyFileSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { llmsTxt, openapi, REPLAY_SUMMARY, siteLlmsTxt } from '../packages/host/src/docs.js';
import { checkPublish } from './publish-guard.mjs';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
for (const dir of ['site/demo', 'site/shots', 'docs/generated']) mkdirSync(at(dir), { recursive: true });

for (const name of ['app.js', 'app.css', 'tokens.css', 'icon.svg']) copyFileSync(at(`packages/host/web/${name}`), at(`site/demo/${name}`));
for (const name of ['tokens.css', 'icon.svg']) copyFileSync(at(`packages/host/web/${name}`), at(`site/${name}`));
for (const name of ['web-phone-approval.png', 'web-desktop-approval.png', 'ios-approval.png', 'ios-race.png', 'ios-changes.png']) copyFileSync(at(`docs/shots/${name}`), at(`site/shots/${name}`));

writeFileSync(at('site/demo/index.html'), `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex">
<title>Cortex, a recorded session</title>
<link rel="icon" href="../icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="tokens.css">
<link rel="stylesheet" href="app.css">
<link rel="stylesheet" href="demo.css">
</head>
<body>
<p class="recording"><span data-claims="required" data-claim="C5">${REPLAY_SUMMARY} No agent runs or receives input from the replay.</span><button type="button" id="again">Start over</button><a href="../">Back</a></p>
<div id="app" class="app"><p class="boot">Loading the recording…</p></div>
<noscript>The replay needs JavaScript. The page at cortex.onl describes the same thing in words and pictures.</noscript>
<script src="recording.js"></script>
<script src="demo.js"></script>
<script type="module" src="app.js"></script>
</body>
</html>
`);

writeFileSync(at('site/llms.txt'), siteLlmsTxt());
writeFileSync(at('docs/generated/cortex-host.llms.txt'), llmsTxt());
writeFileSync(at('docs/generated/openapi.json'), `${JSON.stringify(openapi(), null, 1)}\n`);
console.log('site: client, recording page and short guide are in place; docs/generated/ holds the host guide and OpenAPI document');
console.log(`operations documented: ${Object.keys(JSON.parse(readFileSync(at('docs/generated/openapi.json'), 'utf8')).paths).length} paths`);

// Site round 14 (desk R31, 2026-12-08): cortex.onl no longer publishes copies of the host guide or OpenAPI document.
// Fail if one is back under site/, or if a site file links to or names one. A running host's own routes stay
// nameable: the replay's code and recording carry them as host paths, never as site links.
const MOVED = [
  [/cortex-host\.llms\.txt/, 'names the removed host guide copy'],
  [/href=["']\/openapi\.json["']|\]\(\/openapi\.json\)|cortex\.onl\/openapi\.json/, 'links to the removed OpenAPI copy'],
];
const leftovers = ['site/cortex-host.llms.txt', 'site/openapi.json'].filter((p) => existsSync(at(p)));
const walk = (dir) => readdirSync(dir).flatMap((n) => statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]);
const named = walk(at('site')).filter((f) => !/\.(png|jpe?g|gif|webp|ico)$/i.test(f)).flatMap((f) => {
  const text = readFileSync(f, 'utf8');
  return MOVED.filter(([re]) => re.test(text)).map(([, why]) => `${relative(at('.'), f)} ${why}`);
});
if (leftovers.length || named.length) {
  console.error(`site: moved reference check failed: ${[...leftovers.map((p) => `${p} exists`), ...named].join('; ')}`);
  process.exitCode = 1;
} else {
  console.log('site: no file under site/ links to or names the moved host guide or OpenAPI copies');
}

try {
  const { texts, images } = checkPublish(at('site'));
  console.log(`site: publish guard passed over ${texts} text files`);
  console.log(`site: review these images by eye (${images.length}): ${images.join(', ')}`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
