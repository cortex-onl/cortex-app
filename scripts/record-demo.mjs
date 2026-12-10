// Saves one real session from a running host as the recording the site replays.
//   CORTEX_HOST_URL=http://127.0.0.1:7717 CORTEX_HOST_TOKEN=... node scripts/record-demo.mjs <edit-session-id> <race-id>
// The capture omits the token and agent approval help, replaces the machine name with "your-machine",
// and cuts a title an older host cut mid-word the way the host cuts the same prompt today.
// Allow plays the recorded decision.
// Deny is simulated and stops the playback. The Changes view before the edit is reconstructed.
// The saved patch belongs to the edit session only. The replay sets its own pauses between events.
// The replay works out session status and counts from the events shown so far and the visitor’s answers.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brief } from '../packages/host/src/hub.js';

const [editId, raceId] = process.argv.slice(2);
const base = process.env.CORTEX_HOST_URL, token = process.env.CORTEX_HOST_TOKEN;
if (!editId || !raceId || !base || !token) { console.error('usage: CORTEX_HOST_URL=... CORTEX_HOST_TOKEN=... node scripts/record-demo.mjs <edit-session-id> <race-id>'); process.exit(2); }
const get = async (path) => {
  const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${path} answered ${res.status}`);
  return res.json();
};

const race = await get(`/v1/races/${raceId}`);
const keep = new Set([editId, ...race.sessions.map((s) => s.id)]);
const retitle = (s) => {
  const prompt = (s.last_prompt || race.prompt || '').trim();
  if (s.title === prompt.slice(0, 64)) return { ...s, title: brief(prompt, 64) };
  if (prompt.length > 48 && s.title.endsWith(prompt.slice(0, 48))) return { ...s, title: s.title.slice(0, -48) + brief(prompt, 48) };
  return s;
};
const sessions = (await get('/v1/sessions')).sessions.filter((s) => keep.has(s.id)).map(retitle);
const events = {};
for (const s of sessions) events[s.id] = (await get(`/v1/sessions/${s.id}/events?limit=1000`)).events;
const recording = {
  recorded_at: new Date().toISOString().slice(0, 10),
  edit: editId,
  info: { ...(await get('/v1')), machine: 'your-machine' },
  agents: (await get('/v1/agents')).agents.map(({ approvals, ...agent }) => agent),
  sessions, events, race: { ...race, sessions: race.sessions.map(retitle) },
  changes: await get(`/v1/sessions/${editId}/changes`),
};
const out = fileURLToPath(new URL('../site/demo/recording.js', import.meta.url));
writeFileSync(out, `// A real session, saved by scripts/record-demo.mjs on ${recording.recorded_at}. Replayed by demo.js.\nwindow.CORTEX_RECORDING = ${JSON.stringify(recording, null, 1)};\n`);
console.log(`${out}: ${sessions.length} sessions, ${Object.values(events).reduce((n, e) => n + e.length, 0)} events`);
