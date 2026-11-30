// Puts the generated parts of the site in place: the browser client for the replay, the agent
// guide and OpenAPI document made from the one operations list, the tokens and the screenshots.
//   node scripts/build-site.mjs
// The landing page is hand-written. Deploy the site/ folder as it is.
import { copyFileSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { llmsTxt, openapi, siteLlmsTxt } from '../packages/host/src/docs.js';
import { checkPublish } from './publish-guard.mjs';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
for (const dir of ['site/demo', 'site/shots']) mkdirSync(at(dir), { recursive: true });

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
<p class="recording"><span data-claims="required" data-claim="C5"><b>A real session, recorded.</b> No agent runs and nothing is sent. If you press Deny the replay stops. That branch is not in the recording.</span><button type="button" id="again">Start over</button><a href="../">Back</a></p>
<div id="app" class="app"><p class="boot">Loading the recording…</p></div>
<noscript>The replay needs JavaScript. The page at cortex.onl describes the same thing in words and pictures.</noscript>
<script src="recording.js"></script>
<script src="demo.js"></script>
<script type="module" src="app.js"></script>
</body>
</html>
`);

writeFileSync(at('site/llms.txt'), siteLlmsTxt());
writeFileSync(at('site/cortex-host.llms.txt'), llmsTxt());
writeFileSync(at('site/openapi.json'), `${JSON.stringify(openapi(), null, 1)}\n`);
console.log('site: client, recording page, cortex-host.llms.txt and openapi.json are in place');
console.log(`operations documented: ${Object.keys(JSON.parse(readFileSync(at('site/openapi.json'), 'utf8')).paths).length} paths`);

try {
  const { texts, images } = checkPublish(at('site'));
  console.log(`site: publish guard passed over ${texts} text files`);
  console.log(`site: review these images by eye (${images.length}): ${images.join(', ')}`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
