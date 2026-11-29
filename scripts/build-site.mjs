// Puts the generated parts of the site in place: the browser client for the replay, the agent
// guide and OpenAPI document made from the one operations list, the tokens and the screenshots.
//   node scripts/build-site.mjs
// The hand-written pages in site/ are left alone. Deploy the site/ folder as it is.
import { copyFileSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { llmsTxt, openapi } from '../packages/host/src/docs.js';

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
<p class="recording"><span><b>A real session, recorded.</b> Nothing runs here.</span><button type="button" id="again">Start over</button><a href="../">Back</a></p>
<div id="app" class="app"><p class="boot">Loading the recording…</p></div>
<noscript>The replay needs JavaScript. The page at cortex.onl describes the same thing in words and pictures.</noscript>
<script src="recording.js"></script>
<script src="demo.js"></script>
<script type="module" src="app.js"></script>
</body>
</html>
`);

writeFileSync(at('site/cortex-host.llms.txt'), llmsTxt());
writeFileSync(at('site/openapi.json'), `${JSON.stringify(openapi(), null, 1)}\n`);
console.log('site: client, recording page, cortex-host.llms.txt and openapi.json are in place');
console.log(`operations documented: ${Object.keys(JSON.parse(readFileSync(at('site/openapi.json'), 'utf8')).paths).length} paths`);

// The publish guard. Everything in site/ is public, so a build that would put a private
// name, a private path, a local network name or a secret-shaped string there fails here.
const refused = [
  [/\/Users\/(?!you\/)/, 'a home folder path'],
  [/\b[\w-]+\.(lan|local|internal)\b/, 'a local network name'],
  [/\.ts\.net\b|\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+\b|\b192\.168\.\d+\.\d+\b|\b10\.\d+\.\d+\.\d+\b/, 'a private network address'],
  [/\b(canon|scripts\/core|\.claude)\//, 'a path from the makers\' own tooling'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}\b/, 'an email address'],
  [/\b(sk|pk|ghp|gho|xai)[-_][A-Za-z0-9_-]{20,}\b|\bBearer [A-Za-z0-9_-]{24,}\b/, 'a secret-shaped string'],
  [/\u2014/, 'an em-dash'],
];
const texts = (dir) => readdirSync(at(dir), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? texts(`${dir}/${e.name}`) : /\.(html|css|js|json|txt|md|svg)$/.test(e.name) || e.name === '_headers' ? [`${dir}/${e.name}`] : []);
const hits = [];
for (const file of texts('site')) {
  readFileSync(at(file), 'utf8').split('\n').forEach((line, i) => {
    for (const [pattern, what] of refused) if (pattern.test(line)) hits.push(`${file}:${i + 1}: ${what}: ${line.trim().slice(0, 100)}`);
  });
}
if (hits.length) { console.error(`site: NOT fit to publish, ${hits.length} line(s) refused\n${hits.join('\n')}`); process.exit(1); }
console.log(`site: publish guard passed over ${texts('site').length} text files`);
