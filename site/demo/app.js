// Cortex web client. No build step, no dependencies. It uses the same operations an agent uses
// (see /llms.txt): JSON calls plus one event stream per open session.
const $app = document.getElementById('app');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(3)) { if (kid == null || kid === false) continue; el.append(kid.nodeType ? kid : document.createTextNode(String(kid))); }
  return el;
}

// ---- state -------------------------------------------------------------------------------------
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };
const localOrigin = location.origin || '';
const pairingsKey = 'cortex.hosts';
const activeKey = 'cortex.activeHost';
const demo = Boolean(window.CORTEX_DEMO);
function loadPairings() {
  try {
    const saved = JSON.parse(store.get(pairingsKey));
    if (Array.isArray(saved)) return saved;
  } catch { /* Try the original credential. */ }
  const token = store.get('cortex.token');
  if (!token) return [];
  const migrated = [{ name: location.host || 'This host', url: localOrigin, token }];
  store.set(pairingsKey, JSON.stringify(migrated));
  store.set(activeKey, localOrigin);
  return migrated;
}
let pairings = demo ? [] : loadPairings();
function pagePairing() {
  const requested = location.search && new URLSearchParams(location.search).get('host');
  // Web Push opens a session link on the origin that sent the notification.
  const sessionLink = /^#\/(s|approval)\//.test(location.hash);
  const url = requested || (sessionLink ? localOrigin : store.get(activeKey));
  return pairings.find((pairing) => pairing.url === url) || (sessionLink ? undefined : pairings[0]);
}
let active = demo || pairings.length === 0 ? undefined : pagePairing();
function savePairing(pairing) {
  let latest = pairings;
  try {
    const saved = JSON.parse(store.get(pairingsKey));
    if (Array.isArray(saved)) latest = saved;
  } catch { /* Merge with the in-memory list when storage cannot be read. */ }
  pairings = [...latest.filter(({ url }) => url !== pairing.url), pairing];
  store.set(pairingsKey, JSON.stringify(pairings));
  store.set(activeKey, pairing.url);
  if (pairing.url === localOrigin) store.set('cortex.token', pairing.token);
  active = pairing;
}
function localPairing(token) {
  return { name: pairings.find(({ url }) => url === localOrigin)?.name || location.host || 'This host', url: localOrigin, token };
}
if (!demo && !('indexedDB' in window) && location.hash.startsWith('#token=')) {
  try {
    const token = decodeURIComponent(location.hash.slice(7));
    if (token) savePairing(localPairing(token));
  } catch { /* Keep the current pairing for a malformed link. */ }
  history.replaceState(null, '', location.pathname);
}
const state = { token: demo ? 'recording' : active?.token || '', info: null, agents: [], sessions: [], permissions: [], online: true, timeline: null };
let tabAlerts = store.get('cortex.alerts') === 'on';
function rememberPairing(pairing) {
  if (pairing.token !== state.token || pairing.url !== active?.url) {
    tabAlerts = false;
    store.set('cortex.alerts', '');
  }
  savePairing(pairing);
  state.token = pairing.token;
}
const theme = store.get('cortex.theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
document.documentElement.dataset.theme = theme;

const onThisHost = () => demo || !active || active.url === localOrigin;
const endpoint = (path, url) => !url || url === localOrigin ? path : url + path;

async function api(method, path, body, token = state.token, { url = active?.url, signal } = {}) {
  const headers = body ? { 'content-type': 'application/json' } : {};
  if (path !== '/v1/pair') headers.authorization = `Bearer ${token}`;
  const res = await fetch(endpoint(path, url), {
    method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'error', credentials: 'omit', signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error?.message || `The host answered ${res.status}.`); e.fix = data.error?.fix; e.code = data.error?.code; e.status = res.status; throw e; }
  return data;
}
async function* sse(path, signal) {
  const res = await fetch(endpoint(path, active?.url), { headers: { authorization: `Bearer ${state.token}`, accept: 'text/event-stream' }, redirect: 'error', credentials: 'omit', signal });
  if (!res.ok) {
    if (path.startsWith('/v1/terminals/')) {
      const { error } = await res.json().catch(() => ({}));
      if (error) { const e = new Error(error.message); e.fix = error.fix; throw e; }
    }
    throw new Error(`stream ${res.status}`);
  }
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
      if (data) yield JSON.parse(data);
      else if (block.startsWith(': ready')) yield { type: '_ready' };
    }
  }
}
/** Follow a stream for as long as the page lives, reconnecting from where it stopped. */
function follow(pathFn, onEvent) {
  const ctl = new AbortController(); let stopped = false;
  (async () => {
    let delay = 500;
    while (!stopped) {
      try { for await (const ev of sse(pathFn(), ctl.signal)) { delay = 500; setOnline(true); onEvent(ev); } }
      catch { if (stopped) return; setOnline(false); }
      await sleep(delay); delay = Math.min(delay * 2, 8000);
    }
  })();
  return () => { stopped = true; ctl.abort(); };
}
function setOnline(v) { if (state.online !== v) { state.online = v; renderSide(); } }

// ---- small renderers ---------------------------------------------------------------------------
const ago = (iso) => { const s = Math.max(0, (Date.now() - new Date(iso)) / 1000); return s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`; };
const folder = (p) => (p || '').split('/').filter(Boolean).pop() || '/';
const dotClass = (s) => (s.state === 'running' ? 'running' : s.state === 'waiting' ? 'waiting' : s.last_turn === 'failed' ? 'failed' : s.last_turn === 'completed' ? 'ok' : '');
const stateWord = (s) => (s.state === 'running' ? 'Working' : s.state === 'waiting' ? `Needs you${s.peer ? ` on ${s.peer}` : ''}` : s.state === 'closed' ? 'Closed' : s.last_turn === 'failed' ? 'Stopped with an error' : 'Ready');
const modeWord = (s) => s.agent === 'codex' || s.agent === 'codex-local' ? `${s.mode} mode`
  : s.mode === 'full' ? 'nothing waits for you' : s.mode === 'edits' ? 'commands wait for you' : 'edits and commands wait for you';
const usageWord = (u) => { const n = (u?.input_tokens || 0) + (u?.output_tokens || 0); return n ? ` · ${n >= 1000 ? `${(n / 1000).toFixed(1)}k` : n} tokens${u.cost_usd ? ` · $${u.cost_usd.toFixed(2)}` : ''}` : ''; };
/** Markdown, lightly: fenced code, inline code, bold, links. Everything else is shown as written. */
function md(text) {
  const out = [];
  String(text).split(/```/).forEach((part, i) => {
    if (i % 2) { out.push(h('pre', null, h('code', null, part.replace(/^[\w-]*\n/, '')))); return; }
    const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^\s)]+\))/g; let last = 0, m;
    while ((m = re.exec(part))) {
      if (m.index > last) out.push(part.slice(last, m.index));
      const t = m[0];
      if (t[0] === '`') out.push(h('code', null, t.slice(1, -1)));
      else if (t[0] === '*') out.push(h('b', null, t.slice(2, -2)));
      else { const mm = /\[([^\]]+)\]\(([^)]+)\)/.exec(t); out.push(/^https?:\/\//.test(mm[2]) ? h('a', { href: mm[2], target: '_blank', rel: 'noopener noreferrer' }, mm[1]) : h('code', { title: mm[2] }, mm[1])); } // a file link becomes its name: the file is on the host, not here
      last = m.index + t.length;
    }
    if (last < part.length) out.push(part.slice(last));
  });
  return out;
}
function toast(err) {
  const el = h('div', { class: 'card fail', role: 'alert' }, h('h3', null, err.message || String(err)), err.fix ? h('p', null, err.fix) : null);
  const slot = document.querySelector('.mainpane .scroll') ?? main ?? document.querySelector('.scroll') ?? $app;
  slot?.prepend(el);
  setTimeout(() => el.remove(), 9000);
}
async function decide(id, decision, btn, isMerge) {
  if (btn) btn.disabled = true;
  try { await api('POST', `/v1/permissions/${encodeURIComponent(id)}`, { decision }); await refresh(); }
  catch (e) { toast(e); if (btn) btn.disabled = false; if (isMerge) await refresh().catch(toast); }
}
/** What the agent is asking to do, shown the way a person checks it: a command as a command, an edit as a diff. */
function permBody(p) {
  const i = p.input && typeof p.input === 'object' ? p.input : null;
  const lines = (text, sign, cls, max = 14) => {
    const all = String(text).split('\n'); const shown = all.slice(0, max).map((l) => h('span', { class: cls }, `${sign} ${l}\n`));
    if (all.length > max) shown.push(h('span', { class: 'more' }, `  … ${all.length - max} more lines\n`));
    return shown;
  };
  if (i && p.kind === 'execute' && (i.command || i.cmd)) {
    const { command, cmd, ...context } = i;
    const shown = command || cmd;
    return [
      h('pre', { class: 'cmd' }, `${i.kind === 'writeStdin' ? '' : '$ '}${Array.isArray(shown) ? shown.join(' ') : shown}`),
      p.decisions ? h('pre', null, JSON.stringify(context, null, 2)) : i.description ? h('p', null, i.description) : null,
    ];
  }
  const path = i && [typeof i.diff === 'string' ? i.path : null, i.file_path, i.path, i.notebook_path]
    .find((value) => typeof value === 'string' && value);
  if (i && p.kind === 'edit' && path) {
    const body = [];
    if (typeof i.diff === 'string') {
      body.push(...i.diff.split('\n').map((line) => h('span', {
        class: line.startsWith('-') ? 'del' : line.startsWith('+') ? 'add' : 'more',
      }, `${line}\n`)));
    } else {
      if (typeof i.old_string === 'string') body.push(...lines(i.old_string, '-', 'del'));
      if (typeof i.new_string === 'string') body.push(...lines(i.new_string, '+', 'add'));
      if (typeof i.content === 'string') body.push(...lines(i.content, '+', 'add'));
      if (Array.isArray(i.edits)) i.edits.forEach((e) => { body.push(...lines(e.old_string ?? '', '-', 'del', 6), ...lines(e.new_string ?? '', '+', 'add', 6)); });
    }
    const rel = p.cwd && path.startsWith(`${p.cwd}/`) ? path.slice(p.cwd.length + 1) : path;
    const reported = Array.isArray(i.reported_paths) && i.reported_paths.filter((target) => typeof target === 'string').join(', ');
    const locations = Array.isArray(i.acp_locations) ? i.acp_locations : [];
    const hidden = Object.fromEntries(Object.entries(i).filter(([key]) => ![
      'path', 'file_path', 'notebook_path', 'diff', 'old_string', 'new_string', 'content', 'edits',
      'reported_paths', 'acp_diff_paths', 'acp_locations', 'acp_input_incomplete',
    ].includes(key)));
    return [
      i.acp_input_incomplete ? h('p', { class: 'note warn', role: 'alert' },
        'Preview context is incomplete. Cancel unless the visible details are sufficient to review this action.') : null,
      !reported && rel === p.title.replace(/^[^:]+: /, '') ? null : h('p', { class: 'path' }, rel),
      reported ? h('p', { class: 'path' }, `Agent-reported targets: ${reported}`) : null,
      locations.length ? h('p', { class: 'path' }, `Agent-reported locations: ${locations.map((entry) =>
        typeof entry === 'string' ? entry : JSON.stringify(entry)).join(', ')}`) : null,
      Object.keys(hidden).length ? h('pre', null, JSON.stringify(hidden, null, 2)) : null,
      body.length ? h('pre', { class: 'diff' }, body) : null,
    ];
  }
  if (i && p.kind === 'merge' && typeof i.patch === 'string') {
    return [
      h('p', { class: 'path' }, `${i.checkout} · ${i.target} at ${i.target_sha}`),
      diffView(i.patch, true),
    ];
  }
  const raw = p.input == null ? '' : typeof p.input === 'string' ? p.input : JSON.stringify(p.input, null, 2);
  return raw && raw !== '{}' ? h('pre', null, raw) : null;
}
function permCard(p, withContext) {
  const can = (decision) => p.decisions?.includes(decision) ?? true;
  const persistent = p.decision_scopes?.allow_session === 'persistent';
  const what = p.input?.kind === 'humanCommand' ? 'continue past a checkpoint'
    : p.input?.kind === 'writeStdin' ? 'send terminal input'
    : p.kind === 'edit' ? 'change a file' : p.kind === 'execute' ? 'run a command' : p.kind === 'fetch' ? 'reach the network' : 'do this';
  const isMerge = p.kind === 'merge';
  return h('div', { class: 'card need', 'data-perm': p.id, role: 'group', 'aria-label': `Approval: ${p.title}` },
    h('h3', null, p.title),
    withContext && !isMerge ? h('p', null, `${p.agent} in ${folder(p.cwd)} wants to ${what}.`) : null,
    p.agent === 'codex' && p.tool === 'apply_patch' && p.cwd ? h('p', { class: 'path' }, p.cwd) : null,
    permBody(p),
    h('div', { class: 'acts' },
      can('allow') && h('button', { class: 'btn primary', onclick: (e) => decide(p.id, 'allow', e.currentTarget, isMerge) }, 'Allow'),
      !(typeof window !== 'undefined' && window.CORTEX_DEMO) && !isMerge && can('allow_session') && h('button', { class: 'btn', onclick: (e) => decide(p.id, 'allow_session', e.currentTarget) },
        persistent ? 'Allow persistently' : 'Allow for this session'),
      can('deny') && h('button', { class: 'btn danger', onclick: (e) => decide(p.id, 'deny', e.currentTarget, isMerge) }, 'Deny')));
}

function diffView(patch, showFileModes = false) {
  const lines = [];
  let inHunk = false;
  for (const line of patch.replace(/\n$/, '').split('\n')) {
    const file = /^diff --git a\/(.*) b\/\1$/.exec(line);
    if (file) {
      inHunk = false;
      lines.push(h('span', { class: 'file' }, file[1]));
    }
    else if (!showFileModes && /^(diff |new file|deleted file|old mode|new mode)/.test(line)) continue;
    else if (/^(index |similarity)/.test(line) || !inHunk && /^(--- |\+\+\+ )/.test(line)) continue;
    else {
      if (line.startsWith('@@')) inHunk = true;
      lines.push(h('span', {
        class: line.startsWith('@@') || line.startsWith('\\ No newline') ? 'more'
          : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : null,
      }, line || ' '));
    }
  }
  return h('pre', { class: 'diff' }, lines);
}

// ---- the session timeline ----------------------------------------------------------------------
class Timeline {
  constructor(id, root, onBusy, onReview) {
    this.id = id; this.root = root; this.onBusy = onBusy; this.after = 0; this.tools = new Map(); this.live = null;
    this.onReview = onReview; this.checkpoints = new Map();
    this.afterOutcome = 0; this.outcomes = new Set();
    this.stop = follow(() => `/v1/sessions/${id}/events?after=${this.after}&after_outcome=${this.afterOutcome}`, (ev) => this.apply(ev));
  }
  add(el) {
    const box = this.root.parentElement; const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    this.root.append(el); if (stick) box.scrollTop = box.scrollHeight;
  }
  endLive() { if (this.live) { this.live.remove(); this.live = null; } }
  turnActions(turn) {
    const points = this.checkpoints.get(turn);
    this.checkpoints.delete(turn);
    if (window.CORTEX_DEMO || !points?.has('start')) return;
    this.add(h('div', { class: 'card', 'data-checkpoint-actions': true }, h('div', { class: 'acts' },
      h('button', { class: 'btn', disabled: !points.has('end'), onclick: () => this.onReview(turn) }, 'Changes between checkpoints'),
      h('button', { class: 'btn danger', onclick: async (event) => {
        if (!confirm(`Restore files to their state before turn ${turn}? This can overwrite files changed since then and delete files added since then. Cortex will first save a checkpoint of the current folder, with the same ignore rules as its turn checkpoints; if it cannot, nothing is restored.`)) return;
        const button = event.currentTarget;
        button.disabled = true;
        try { await api('POST', `/v1/sessions/${this.id}/restore`, { turn, at: 'start' }); }
        catch (e) { toast(e); }
        finally { button.disabled = false; }
      } }, 'Restore to before this turn'))));
  }
  apply(ev) {
    if (ev.type === '_ready') return;
    if (ev.outcome_seq) this.afterOutcome = Math.max(this.afterOutcome, ev.outcome_seq);
    else if (!ev.ephemeral) { if (ev.seq <= this.after) return; this.after = ev.seq; }
    const d = ev.data || {};
    if (ev.type === 'git.outcome_unknown' && d.action) {
      if (this.outcomes.has(d.action)) return;
      this.outcomes.add(d.action);
    }
    switch (ev.type) {
      case 'turn.started': this.add(h('div', { class: 'msg user' }, d.text)); this.onBusy(true, false, ev.seq); break;
      case 'message.delta':
        if (!this.live) { this.live = h('div', { class: 'msg agent live', 'aria-live': 'polite' }); this.add(this.live); }
        if (d.snapshot) this.live.textContent = d.text; else this.live.append(d.text);
        this.root.parentElement.scrollTop = this.root.parentElement.scrollHeight;
        break;
      case 'message.completed': this.endLive(); this.add(h('div', { class: 'msg agent' }, md(d.text))); break;
      case 'tool.started': {
        this.endLive();
        const out = h('pre', null, 'Running…');
        const el = h('details', { class: 'tool' }, h('summary', null, h('span', { class: 'kind' }, d.kind), d.title), out);
        this.tools.set(d.id, { el, out }); this.add(el); break;
      }
      case 'tool.completed': { const t = this.tools.get(d.id); if (t) { t.el.classList.add(d.status); t.out.textContent = d.output || '(no output)'; } break; }
      case 'permission.requested': this.endLive(); this.add(permCard(d, false)); break;
      case 'permission.resolved': {
        const card = this.root.querySelector(`[data-perm="${d.id}"]`);
        if (card) { card.classList.remove('need'); card.querySelector('.acts')?.replaceWith(h('p', null, d.decision === 'deny' ? (d.requested_decision ? 'Declined by Cortex. ' + (d.note || '') : 'Denied.') : d.decision === 'cancelled' ? `Cancelled. ${d.note || ''}` : d.decision === 'allow_session' && d.decision_scope === 'persistent' ? 'Persistent approval recorded.' : d.decision === 'allow_session' ? 'Allowed for this session.' : 'Allowed.')); }
        break;
      }
      case 'permission.auto': this.add(h('div', { class: d.decision === 'cancelled' ? 'note warn' : 'note' },
        d.decision === 'cancelled' ? `Cancelled without asking: ${d.title} (${d.rule}).` : `Allowed without asking: ${d.title} (${d.rule}).`)); break;
      case 'permission.skipped': this.add(h('div', { class: 'note warn', role: 'status' }, `Not asked: ${d.title}. ${d.note}`)); break;
      case 'plan.updated': this.add(h('div', { class: 'card' }, h('h3', null, 'Plan'), d.entries.map((e) => h('p', null, `${e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '→' : '·'} ${e.content}`)))); break;
      case 'checkpoint.created': {
        if (d.turn > 0) {
          const points = this.checkpoints.get(d.turn) || new Set();
          points.add(d.at); this.checkpoints.set(d.turn, points);
        }
        break;
      }
      case 'checkpoint.purged':
        this.checkpoints.clear();
        for (const actions of this.root.querySelectorAll('[data-checkpoint-actions]')) actions.remove();
        break;
      case 'checkpoint.restore_interrupted':
        this.add(h('div', { class: 'note warn' }, d.saved_as === undefined
          ? 'A restore was interrupted. Check the restore journal on the host.'
          : `A restore was interrupted. Recover using checkpoint ${d.saved_as} on the host.`));
        break;
      case 'checkpoint.restored':
        this.add(h('div', { class: 'note' }, `Restored checkpoint ${d.turn} (${d.at}). Undo checkpoint number ${d.saved_as}.`));
        break;
      case 'turn.completed': this.endLive(); this.turnActions(d.turn); this.onBusy(false, true, ev.seq); break;
      case 'turn.failed': this.endLive(); this.add(h('div', { class: 'card fail' }, h('h3', null, d.message), h('p', null, d.fix))); this.turnActions(d.turn); this.onBusy(false, true, ev.seq); break;
      case 'git.outcome_unknown': this.add(h('div', { class: 'note warn', role: 'status' }, [d.message, d.fix].filter(Boolean).join(' '))); break;
      case 'session.closed': this.add(h('div', { class: 'note' }, 'This session is closed.')); this.onBusy(false, true, ev.seq); break;
    }
  }
}

// ---- screens -----------------------------------------------------------------------------------
const route = () => {
  const [, name, id, permission] = location.hash.split('/');
  return { name: name || 'home', id, permission };
};
let side, main, notificationSettings, syncRaceApproval, stopTerminal, limitedView;

function renderSide() {
  if (!side) return;
  const r = route();
  const row = (s) => h('button', { class: `row${(r.name === 's' || r.name === 'terminal') && r.id === s.id ? ' on' : ''}`, onclick: () => { location.hash = `#/s/${s.id}`; } },
    h('span', { class: `dot ${dotClass(s)}`, title: stateWord(s) }),
    h('span', { class: 'main' }, h('span', { class: 'title' }, s.title), h('span', { class: 'meta' }, `${s.agent_label}${s.model ? ` · ${s.model}` : ''} · ${folder(s.cwd)}${s.peer ? ` · ${s.peer}` : ''} · ${ago(s.updated_at)}`), s.last_message ? h('span', { class: 'snip' }, s.last_message) : null));
  const open = state.sessions.filter((s) => s.state !== 'closed');
  const working = open.filter((s) => s.state === 'running' || s.state === 'waiting');
  const rest = open.filter((s) => !working.includes(s));
  document.title = state.permissions.length ? `(${state.permissions.length}) Cortex` : 'Cortex';
  side.replaceChildren(
    h('header', { class: 'bar' },
      h('h1', null, 'Cortex', h('span', { class: 'sub' }, state.online ? `${state.info?.machine || 'this host'} · ${state.info?.agents_ready?.length || 0} agents detected` : 'Reconnecting to the host…')),
      h('button', { class: 'btn quiet', 'aria-label': 'Switch between light and dark', onclick: () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; store.set('cortex.theme', t); } }, 'Theme'),
      !window.CORTEX_DEMO && 'Notification' in window && window.Notification.permission !== 'denied' &&
        h('button', { class: 'btn quiet', title: 'Tell me when an agent needs an answer and this tab is hidden',
          'aria-pressed': String(tabAlerts), onclick: toggleTabAlerts }, 'Alerts'),
      // The replay answers session and race starts with 409, so it offers no way to start one.
      !demo && h('button', { class: 'btn primary', title: 'New session (n)', onclick: () => { location.hash = '#/new'; } }, 'New')),
    h('div', { class: 'scroll' },
      notificationSettings,
      state.permissions.length ? [h('div', { class: 'label' }, 'Needs you'), state.permissions.map((p) => permCard(p, true))] : null,
      working.length ? [h('div', { class: 'label' }, 'Working'), working.map(row)] : null,
      rest.length ? [h('div', { class: 'label' }, 'Sessions'), rest.map(row)] : null,
      !open.length ? h('div', { class: 'empty' }, h('h2', null, 'No sessions yet'), h('p', null, 'Start an agent in a folder on this machine. It keeps working when you close this tab.'), !demo && h('button', { class: 'btn primary', onclick: () => { location.hash = '#/new'; } }, 'Start a session')) : null),
    h('footer', { class: 'foot' }, !demo && [h('a', { href: '#/hosts' }, 'Hosts'), h('a', { href: '#/plans' }, 'Plans'), h('a', { href: '#/devices' }, 'Devices'), h('a', { href: '#/profiles' }, 'Profiles'), h('a', { href: '#/terminal' }, 'Terminal'), h('span', null, 'For agents:'), h('a', { href: endpoint('/llms.txt', active?.url), target: '_blank', rel: 'noopener' }, 'llms.txt'), h('a', { href: endpoint('/openapi.json', active?.url), target: '_blank', rel: 'noopener' }, 'openapi.json')]));
}

function renderApproval(session, id) {
  const pending = state.permissions.find((p) => p.id === id && p.session_id === session);
  main.replaceChildren(
    h('header', { class: 'bar' }, h('a', { class: 'btn quiet', href: `#/s/${encodeURIComponent(session)}` }, 'Open session'),
      h('h1', null, 'Review approval')),
    h('div', { class: 'scroll' }, pending ? permCard(pending, true) : h('p', { class: 'note' }, 'This approval is no longer waiting.')));
}

function changeDetails(changes) {
  return [
    h('p', { class: 'asked' }, changes.summary),
    changes.files.length && h('ul', { class: 'files' }, changes.files.map((f) => h('li', null,
      h('code', null, f.path), h('span', null, f.added == null ? f.change : `${f.change} · +${f.added} −${f.removed}`)))),
    changes.patch && diffView(changes.patch),
    changes.truncated && h('p', { class: 'note' }, 'The patch is incomplete. Check the listed files in the project folder.'),
  ].filter(Boolean);
}

function gitFailure(error) {
  return [h('p', null, error.message), error.fix && h('p', { class: 'note' }, error.fix)].filter(Boolean);
}

function gitPanel(path, initial, refreshChanges, showBranchReview) {
  const result = () => h('div', { role: 'status', 'aria-live': 'polite' });
  const selection = h('div', null);
  const message = h('textarea', { required: true, maxlength: 5000, rows: 2 });
  const title = h('input', { type: 'text', required: true });
  const body = h('textarea', { rows: 3 });
  const draft = h('input', { type: 'checkbox', checked: true });
  const context = h('p', { class: 'note' }, initial.branch || 'Detached HEAD');
  const commitResult = result(), pushResult = result(), pullResult = result();
  const commit = h('button', { type: 'submit', class: 'btn primary' }, 'Commit');
  const push = h('button', { type: 'button', class: 'btn' }, 'Push');
  const pull = h('button', { type: 'submit', class: 'btn' }, 'Open pull request');
  const buttons = [commit, push, pull];
  let active = false, files = [];
  function updateButtons() {
    buttons.forEach((button) => { button.disabled = active; });
    commit.disabled = active || !files.some((file) => file.checked);
  }
  function listFiles(paths) {
    const picked = new Set(files.filter((file) => file.checked).map((file) => file.value));
    files = paths.map((entry) => {
      const value = typeof entry === 'string' ? entry : entry.path;
      const input = h('input', { type: 'checkbox', value, checked: picked.has(value), onchange: updateButtons });
      input.gitState = typeof entry === 'string' ? '' : entry.state;
      return input;
    });
    selection.replaceChildren(...(files.length ? files.map((input) => h('label', { class: 'check' }, input,
      h('code', null, input.value), input.gitState && h('span', { class: 'note' }, input.gitState)))
      : [h('p', { class: 'note' }, 'No changed files to select.')]));
    updateButtons();
  }

  async function loadStatus() {
    try {
      const status = await api('GET', path);
      context.textContent = [status.branch || 'Detached HEAD',
        status.upstream && (status.ahead == null ? `comparison with ${status.upstream} unavailable`
          : `${status.ahead} ahead, ${status.behind} behind ${status.upstream}`),
        'Push and branch review cover the whole repository'].filter(Boolean).join(' · ');
      const names = [...new Set([...status.staged, ...status.unstaged])];
      listFiles(names.map((path) => ({ path, state: status.staged.includes(path)
        ? status.unstaged.includes(path) ? 'staged version; worktree also changed' : 'staged'
        : 'worktree' })));
      try {
        const { events, outcomes } = await api('GET', path.replace(/\/git$/, '/events'));
        const unknown = outcomes?.at(-1) ?? [...events].reverse().find((event) => event.type === 'git.outcome_unknown');
        if (unknown?.data?.message) context.textContent = [unknown.data.message, unknown.data.fix, context.textContent].filter(Boolean).join(' · ');
      } catch { /* The branch line stays available when the log cannot be read. */ }
    } catch (error) {
      context.textContent = [error.message, error.fix].filter(Boolean).join(' ');
    }
  }

  async function act(output, endpoint, input, onSuccess) {
    if (active) return;
    active = true;
    updateButtons();
    output.replaceChildren(h('p', { class: 'note' }, 'Working…'));
    try {
      const answer = await api('POST', path + endpoint, input);
      output.replaceChildren(...onSuccess(answer));
    } catch (error) { output.replaceChildren(...gitFailure(error)); }
    finally { active = false; updateButtons(); }
  }

  const commitForm = h('form', { class: 'form', onsubmit: (event) => {
    event.preventDefault();
    const paths = files.filter((file) => file.checked).map((file) => file.value);
    if (!paths.length) return;
    return act(commitResult, '/commits', { message: message.value, paths }, ({ sha, message: warning, fix }) => {
      message.value = '';
      files.forEach((file) => { file.checked = false; });
      refreshChanges().catch(() => {});
      loadStatus();
      return [h('p', null, `Committed ${sha.slice(0, 12)}.`),
        ...(warning ? [h('p', { class: 'note warn' }, [warning, fix].filter(Boolean).join(' '))] : [])];
    });
  } }, h('h2', null, 'Commit'), selection, h('label', null, 'Commit message', message), commit, commitResult);
  push.addEventListener('click', () => act(pushResult, '/push', {}, ({ branch, remote, sha, message: warning, fix }) => {
    loadStatus();
    return [h('p', null, `Pushed ${branch} to ${remote} at ${sha.slice(0, 12)}.`),
      ...(warning ? [h('p', { class: 'note warn' }, [warning, fix].filter(Boolean).join(' '))] : [])];
  }));
  const pullForm = h('form', { class: 'form', onsubmit: (event) => {
    event.preventDefault();
    return act(pullResult, '/pulls', { title: title.value, body: body.value, draft: draft.checked },
      ({ url }) => [h('p', null, h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url))]);
  } }, h('h2', null, 'Pull request'), h('label', null, 'Title', title), h('label', null, 'Description', body),
  h('label', { class: 'check' }, draft, 'Draft'), pull, pullResult);

  listFiles(initial.files.map((file) => file.path));
  loadStatus();
  return h('section', { class: 'git-panel' }, context, commitForm, h('div', { class: 'form' }, push, pushResult), pullForm,
    h('button', { class: 'btn quiet', onclick: showBranchReview }, 'Review branch'));
}

function branchReview(path, back) {
  const base = h('input', { type: 'text', placeholder: 'Remote default' });
  const compare = h('button', { class: 'btn', type: 'submit' }, 'Compare');
  const result = h('div', { class: 'review-content', 'aria-live': 'polite' });
  async function load() {
    compare.disabled = true;
    result.replaceChildren(h('p', { class: 'note' }, 'Reading branch changes…'));
    try {
      const value = base.value.trim();
      const c = await api('GET', path + '/review' + (value ? `?base=${encodeURIComponent(value)}` : ''));
      result.replaceChildren(...[
        h('h2', null, `${c.branch || 'HEAD'} against ${c.base}`),
        c.commits.length ? h('ul', { class: 'files' }, c.commits.map(({ sha, subject }) =>
          h('li', null, h('code', null, sha.slice(0, 12)), h('p', null, subject)))) : h('p', null, 'No branch commits.'),
        c.commits_truncated && h('p', { class: 'note' }, 'Showing the latest 100 branch commits.'),
        ...changeDetails(c),
      ].filter(Boolean));
    } catch (error) { result.replaceChildren(...gitFailure(error)); }
    finally { compare.disabled = false; }
  }
  const form = h('form', { class: 'form', onsubmit: (event) => { event.preventDefault(); load(); } },
    h('label', null, 'Base branch', base), compare);
  load();
  return [h('button', { class: 'btn quiet', onclick: back }, '‹ Changes'), form, result];
}

function renderSession(id) {
  const s = state.sessions.find((x) => x.id === id);
  const timeline = h('div', { class: 'timeline' });
  const text = h('textarea', { rows: 1, placeholder: 'Message the agent', 'aria-label': 'Message the agent' });
  const send = h('button', { class: 'btn primary' }, 'Send');
  const stopBtn = h('button', { class: 'btn danger hide' }, 'Stop');
  const review = h('div', { class: 'review hide' });
  const memory = !window.CORTEX_DEMO && s && !s.peer && state.info?.scopes?.includes('control')
    ? h('div', { class: 'timeline hide' }) : null;
  let canPropose = false, reviewing = false;
  const updateMemory = () => memory?.classList.toggle('hide', !canPropose || reviewing);
  const busy = (v, finished, seq) => {
    if (seq <= s?.seq) return; // Older replay frames must not override the session snapshot.
    send.classList.toggle('hide', v); stopBtn.classList.toggle('hide', !v);
    canPropose = finished && !v;
    updateMemory();
  };
  if (memory) {
    const result = h('div', { 'aria-live': 'polite' });
    const propose = h('button', { class: 'btn', onclick: async () => {
      propose.disabled = true;
      try {
        const { showMemoryProposal } = await import('./memory.js');
        showMemoryProposal(h, result, await api('POST', `/v1/sessions/${id}/memory`));
      } catch (e) { toast(e); }
      finally { propose.disabled = false; }
    } }, 'Propose to memory');
    memory.append(h('div', { class: 'card' }, propose, result));
  }
  const submit = async () => {
    const value = text.value.trim(); if (!value) return;
    send.disabled = true;
    try { await api('POST', `/v1/sessions/${id}/turns`, { text: value }); text.value = ''; } catch (e) { toast(e); }
    send.disabled = false;
  };
  send.addEventListener('click', submit);
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(min-width: 900px)').matches) { e.preventDefault(); submit(); } });
  stopBtn.addEventListener('click', () => api('POST', `/v1/sessions/${id}/interrupt`).catch(toast));
  // What the folder looks like next to its last commit: the review step after the agent worked.
  const reviewBtn = h('button', { class: 'btn quiet', 'aria-pressed': 'false' }, 'Changes');
  const showReview = async (turn) => {
    reviewing = true;
    review.classList.remove('hide'); timeline.classList.add('hide'); updateMemory();
    reviewBtn.setAttribute('aria-pressed', 'true'); reviewBtn.textContent = 'Timeline';
    review.replaceChildren(h('p', { class: 'note' }, 'Reading the folder…'));
    const details = h('div', { class: 'review-content' });
    const refreshChanges = async () => {
      const c = await api('GET', `/v1/sessions/${id}/changes${turn === undefined ? '' : `?turn=${turn}`}`);
      details.replaceChildren(...changeDetails(c));
      return c;
    };
    try {
      const c = await refreshChanges();
      if (!c.git || turn !== undefined || window.CORTEX_DEMO) review.replaceChildren(details);
      else {
        const path = `/v1/sessions/${id}/git`;
        const showBranch = () => review.replaceChildren(...branchReview(path, () => showReview()));
        review.replaceChildren(gitPanel(path, c, refreshChanges, showBranch), details);
      }
    } catch (e) { review.replaceChildren(); toast(e); }
  };
  reviewBtn.addEventListener('click', () => {
    if (!reviewing) return showReview();
    reviewing = false;
    review.classList.add('hide'); timeline.classList.remove('hide'); updateMemory();
    reviewBtn.setAttribute('aria-pressed', 'false'); reviewBtn.textContent = 'Changes';
  });
  main.replaceChildren(
    h('header', { class: 'bar' },
      h('button', { class: 'btn quiet only-phone', 'aria-label': 'Back to sessions', onclick: () => { location.hash = '#/'; } }, '‹ Back'),
      h('h1', null, h('span', { class: 't' }, s?.title || 'Session'), h('span', { class: 'sub' }, s ? `${s.agent_label}${s.model ? ` · ${s.model}` : ''}${s.profile ? ' · ' + s.profile : ''} · ${modeWord(s)} · ${s.cwd}${usageWord(s.usage)}` : id)),
      reviewBtn,
      !demo && !s?.peer && h('a', { class: 'btn quiet terminal-link', href: `#/terminal/${id}` }, 'Terminal'),
      // The replay refuses Close, Send and Stop, so it does not offer them (site round 9 codex F3).
      !demo && h('button', { class: 'btn quiet', onclick: () => closeSession(id, s) }, 'Close')),
    h('div', { class: 'scroll' }, timeline, memory, review),
    ...(demo ? [] : [h('div', { class: 'composer' }, text, send, stopBtn)]));
  state.timeline?.stop();
  state.timeline = new Timeline(id, timeline, busy, showReview);
  busy(s?.state === 'running' || s?.state === 'waiting', Boolean(s?.last_turn || s?.state === 'closed'));
}

async function closeSession(id, session) {
  if (!confirm('Close this session? Cortex requests that the agent stop.')) return;
  const remove = session?.worktree && !session.worktree_removed &&
    confirm('Remove the worktree folder?');
  const path = '/v1/sessions/' + id + (remove ? '?worktree=remove' : '');
  try {
    try { await api('DELETE', path); }
    catch (err) {
      if (!remove || !['worktree_dirty', 'worktree_has_submodules'].includes(err.code)) throw err;
      if (!confirm('Discard the local files and changes in this worktree, including ignored files and submodules?')) return;
      await api('DELETE', path + '&force=true');
    }
    location.hash = '#/';
    refresh();
  } catch (err) { toast(err); }
}

function renderNew() {
  const recent = [...new Set(state.sessions.filter((s) => !s.peer).map((s) => s.source_cwd || s.worktree?.repo || s.cwd))].slice(0, 12);
  const ready = state.agents.filter((a) => a.runs !== 'test' || a.available);
  const agentNotes = { local: 'Local option', hosted: 'Configured model server', test: 'Scripted test agent' };
  const pick = (a, type) => h('label', { class: 'pick' }, h('input', { type, name: 'agent', value: a.id, disabled: !a.available }), h('b', null, a.label), h('span', null, a.available ? (agentNotes[a.runs] || 'Uses the agent’s own login') : 'Unavailable on this host'));
  const modes = [
    ['ask', 'Ask', 'The local tool loop asks about edits and commands unless you allowed that tool for this session. Cortex requests read-only access from the Codex app server. Cortex offers one-time approval for supported patches with a complete preview and verified in-folder targets, and rechecks the paths on Allow. Cortex shows supported command approvals. Trusted Codex commands can run without asking. Ask and edits ask Codex to turn web search off and to start no MCP servers. Cortex tries to stop the turn when it sees a web search or MCP tool item. It also tries to stop the turn when a file change reported by Codex in either transport names a hard link or symbolic link in any path component inside the session folder.'],
    ['edits', 'Edits', 'The host allows local edit requests. Cortex requests workspace-write access from the Codex app server. Cortex declines explicit patch requests and shows supported command approvals. Trusted commands can run without asking. The app server records a completed edit only when the session folder still has the device and inode saved when the session was created, every parent is a real directory, an added or updated path (for a move, its new path) is a regular file with one link, and a deleted path (for a move, its old path) is gone or still a regular file with one link. The exec JSON fallback records reported edits after the folder and link checks. Ask and edits ask Codex to turn web search off and to start no MCP servers. Cortex tries to stop the turn when it sees a web search or MCP tool item. It also tries to stop the turn when a file change reported by Codex in either transport names a hard link or symbolic link in any path component inside the session folder.'],
    ['full', 'Full', 'The host skips approval prompts. Cortex keeps the Codex web search and MCP server defaults.'],
  ];
  const modeHelp = h('p', { class: 'note' }, modes[0][2]);
  const modeSel = h('select', { name: 'mode', 'aria-label': 'Approval mode', onchange: (e) => { modeHelp.textContent = modes.find((m) => m[0] === e.target.value)[2]; } }, modes.map((m) => h('option', { value: m[0] }, m[1])));
  const model = h('select', { name: 'model' }, h('option', { value: '' }, 'Agent default'));
  const agentsBox = h('div', { class: 'picks' });
  const raceBox = h('input', { type: 'checkbox', name: 'race' });
  const drawAgents = () => agentsBox.replaceChildren(...(ready.length ? ready.map((a) => pick(a, raceBox.checked ? 'checkbox' : 'radio')) : [h('p', { class: 'note' }, 'Looking for agents on this machine…')]));
  drawAgents();
  agentsBox.addEventListener('change', () => {
    const chosen = state.agents.find((a) => a.id === agentsBox.querySelector('input:checked')?.value);
    model.replaceChildren(h('option', { value: '' }, chosen?.needs_model ? 'Largest installed model' : 'Agent default'), ...(chosen?.models || []).map((m) => h('option', { value: m }, m)));
    drawProfiles();
  });
  const selectedAgents = () => Array.from(agentsBox.querySelectorAll('input:checked'), (input) => input.value);
  const profileBox = h('div', { class: 'form hide' });
  const profileSelections = new Map();
  let profiles = [];
  let profileState = window.CORTEX_DEMO ? 'ready' : 'loading';
  let starting = false;
  const allowDefaults = h('input', { type: 'checkbox', name: 'use_agent_defaults',
    onchange: () => { start.disabled = !canStart(); } });
  const canStart = () => !starting && (profileState === 'ready' || (profileState === 'failed' && allowDefaults.checked));
  const start = h('button', { class: 'btn primary', type: 'submit', disabled: !canStart() }, 'Start');
  const drawProfiles = () => {
    start.disabled = !canStart();
    const rows = [];
    if (profileState === 'loading') rows.push(h('p', { role: 'status' }, 'Loading profiles…'));
    if (profileState === 'failed') {
      rows.push(h('p', { role: 'alert' }, 'Profiles could not be loaded.'),
        h('button', { class: 'btn', type: 'button', onclick: loadProfiles }, 'Retry profiles'),
        h('label', { class: 'check' }, allowDefaults, 'Use agent defaults without profiles'));
    }
    for (const agent of selectedAgents()) {
      const names = profiles.filter((p) => p.agent === agent && !p.unavailable).map((p) => p.name);
      if (!names.length) continue;
      const choices = profileSelections.get(agent) || [''];
      profileSelections.set(agent, choices);
      const label = state.agents.find((a) => a.id === agent).label;
      for (const [index, profile] of choices.entries()) {
        const selection = h('select', { onchange: (event) => { choices[index] = event.target.value; } },
          h('option', { value: '' }, 'Agent default'), names.map((name) => h('option', { value: name }, name)));
        selection.value = profile;
        rows.push(h('label', null, raceBox.checked ? 'Profile for ' + label + ' racer ' + (index + 1) : 'Profile', selection));
        if (index > 0) rows.push(h('button', { class: 'btn quiet', type: 'button', onclick: () => {
          choices.splice(index, 1); drawProfiles();
        } }, 'Remove ' + label + ' racer ' + (index + 1)));
        if (!raceBox.checked) break;
      }
      if (raceBox.checked) rows.push(h('button', { class: 'btn', type: 'button', onclick: () => {
        choices.push(''); drawProfiles();
      } }, 'Add another ' + label + ' racer'));
    }
    profileBox.replaceChildren(...rows);
    profileBox.classList.toggle('hide', rows.length === 0);
  };
  async function loadProfiles() {
    profileState = 'loading';
    profiles = [];
    profileSelections.clear();
    allowDefaults.checked = false;
    drawProfiles();
    try {
      const result = await api('GET', '/v1/profiles');
      if (!Array.isArray(result.profiles)) throw new Error('Invalid profile catalog');
      profiles = result.profiles;
      profileState = 'ready';
    } catch { profileState = 'failed'; }
    drawProfiles();
  }
  const own = h('input', { type: 'checkbox', name: 'worktree' });
  const ownLabel = h('label', { class: 'check', hidden: true }, own, h('span', null, 'Own worktree'));
  const folderInput = h('input', { type: 'text', name: 'cwd', required: true, placeholder: '/path/to/project', list: 'recent', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', value: recent[0] || '' });
  let probe = 0;
  const checkFolder = async () => {
    const current = ++probe;
    own.checked = false;
    ownLabel.hidden = true;
    if (!folderInput.value || raceBox.checked) return;
    try {
      const result = await api('GET', '/v1/folders/inspect?cwd=' + encodeURIComponent(folderInput.value));
      if (current === probe && result.git) ownLabel.hidden = false;
    } catch { /* the folder or inspection route may be unavailable */ }
  };
  folderInput.addEventListener('input', checkFolder);
  raceBox.addEventListener('change', () => { drawAgents(); profileSelections.clear(); drawProfiles(); return checkFolder(); });
  checkFolder();
  const form = h('form', { class: 'form', onsubmit: async (e) => {
    e.preventDefault();
    if (!canStart()) return;
    const f = new FormData(form); const agents = selectedAgents();
    starting = start.disabled = true;
    try {
      if (!agents.length) throw new Error('Pick an agent first.');
      if (raceBox.checked) {
        const racers = agents.flatMap((agent) => (profileSelections.get(agent) || ['']).map((profile) => profile ? { agent, profile } : agent));
        const race = await api('POST', '/v1/races', { prompt: f.get('prompt'), cwd: f.get('cwd'), agents: racers, mode: f.get('mode') });
        await refresh(); location.hash = `#/race/${race.id}`;
      } else {
        const profile = profileSelections.get(agents[0])?.[0] || undefined;
        const s = await api('POST', '/v1/sessions', { agent: agents[0], profile, cwd: f.get('cwd'), prompt: f.get('prompt'), mode: f.get('mode'), model: f.get('model') || undefined, worktree: own.checked });
        await refresh(); location.hash = `#/s/${s.id}`;
      }
    } catch (err) {
      toast(err);
      starting = false;
      start.disabled = !canStart();
    }
  } },
    h('label', null, 'Task', h('textarea', { name: 'prompt', required: true, autofocus: true, placeholder: 'What should the agent do?' })),
    h('div', { class: 'label' }, 'Agent'), agentsBox,
    h('label', { class: 'check' }, raceBox, h('span', null, 'Send the same task to several agents and compare the answers')), profileBox,
    h('label', null, 'Folder on this machine', folderInput, h('datalist', { id: 'recent' }, recent.map((d) => h('option', { value: d })))), ownLabel,
    h('div', { class: 'pair' }, h('label', null, 'Model', model), h('label', null, 'Approvals', modeSel)), modeHelp,
    h('p', { class: 'note' }, 'Cortex requests the selected mode’s sandbox for the Codex exec JSON fallback. Local Codex settings and configured arguments can override it.'),
    h('div', { class: 'submit' }, start));
  if (!window.CORTEX_DEMO) loadProfiles();
  main.replaceChildren(
    h('header', { class: 'bar' }, h('button', { class: 'btn quiet only-phone', onclick: () => { location.hash = '#/'; } }, '‹ Back'), h('h1', null, 'New session')),
    h('div', { class: 'scroll' }, form));
}

function raceComparison(race, comparison, onMerge) {
  const columns = comparison.racers.map((racer, i) => {
    const session = race.sessions.find((s) => s.id === racer.racer);
    const sections = racer.patch ? racer.patch.split(/(?=^diff --git )/m) : [];
    return {
      ...racer, label: `${i + 1}. ${session.agent_label}${session.model ? ` · ${session.model}` : ''}`,
      paths: new Map(racer.files.map((file, j) => [file.path, { ...file, patch: sections[j] }])),
    };
  });
  const paths = [...new Set(columns.flatMap((column) => [...column.paths.keys()]))].sort();
  const inputs = [];
  const message = h('input', { name: 'message', type: 'text', required: true, value: 'Combine race changes' });
  const submit = h('button', { class: 'btn primary', type: 'submit', disabled: true }, 'Merge');
  const rows = paths.map((path) => h('section', { class: 'race-file' }, h('h3', null, h('code', null, path)),
    h('div', { class: 'race' }, columns.map((racer) => {
      const file = racer.paths.get(path);
      if (!file) return h('div', { class: 'card' }, h('b', null, racer.label), h('p', null, 'No change'));
      const input = h('input', { type: 'checkbox', disabled: racer.truncated,
        'aria-label': `Select ${path} from ${racer.label}`,
        onchange: () => { submit.disabled = !inputs.some(({ input }) => input.checked); } });
      inputs.push({ input, path, racer: racer.racer });
      return h('div', { class: 'card' }, h('label', { class: 'check' }, input, racer.label),
        h('p', { class: 'note' }, file.added == null ? file.change : `${file.change} · +${file.added} −${file.removed}`),
        file.patch && diffView(file.patch, true));
    }))));
  if (!paths.length) return h('p', { class: 'note' }, 'No racer changed any files.');
  return h('form', { class: 'race-compare', onsubmit: async (event) => {
    event.preventDefault();
    const files = new Map();
    for (const { input, path, racer } of inputs) {
      if (!input.checked) continue;
      if (!files.has(racer)) files.set(racer, []);
      files.get(racer).push(path);
    }
    submit.disabled = true;
    try { await onMerge([...files].map(([racer, files]) => ({ racer, files })), message.value); }
    catch (error) { toast(error); }
    finally { submit.disabled = !inputs.some(({ input }) => input.checked); }
  } }, columns.filter((racer) => racer.truncated).map((racer) => h('p', { class: 'note' }, `${racer.label}. ${racer.summary}`)),
  rows, h('label', null, 'Commit message', message), submit);
}

async function renderRace(id) {
  const box = h('div', { class: 'race' });
  const asked = h('p', { class: 'asked' });
  const comparison = h('div', { class: 'race-compare' });
  const result = h('div', { class: 'race-compare', 'aria-live': 'polite' });
  const approval = h('div');
  const url = `/v1/races/${id}`;
  let race, built, shownApproval;
  const here = () => route().name === 'race' && route().id === id;
  const apply = h('button', { class: 'btn primary', onclick: async () => {
    apply.disabled = true;
    try {
      const { permission } = await api('POST', url + '/apply', { sha: built.sha });
      state.permissions = [...state.permissions.filter((p) => p.id !== permission.id), permission];
      if (here()) syncRaceApproval?.();
      await refresh();
    } catch (error) { apply.disabled = false; toast(error); }
  } }, 'Apply');
  const compare = h('button', { class: 'btn quiet hide', onclick: async () => {
    compare.disabled = true;
    try {
      const data = await api('GET', url + '/compare');
      comparison.replaceChildren(raceComparison(race, data, async (pick, message) => {
        if (shownApproval) throw new Error('Answer the pending approval before building again.');
        result.replaceChildren();
        built = await api('POST', url + '/merge', { pick, message });
        if (built.conflicts.length) {
          result.replaceChildren(h('div', { class: 'card fail' }, h('h3', null, 'Conflicting paths'),
            h('ul', null, built.conflicts.map((path) => h('li', null, h('code', null, path))))));
          return;
        }
        apply.disabled = Boolean(shownApproval);
        result.replaceChildren(h('h3', null, built.branch), diffView(built.patch, true), apply);
      }));
    } catch (error) { toast(error); }
    finally { compare.disabled = false; }
  } }, 'Compare');

  syncRaceApproval = () => {
    const pending = state.permissions.find((p) => p.race_id === id);
    if (pending?.id === shownApproval?.id) return;
    approval.replaceChildren(...(pending ? [permCard(pending, false)] : []));
    shownApproval = pending;
    apply.disabled = Boolean(pending);
    if (!pending) draw();
  };
  main.replaceChildren(h('header', { class: 'bar' }, h('button', { class: 'btn quiet only-phone', onclick: () => { location.hash = '#/'; } }, '‹ Back'), h('h1', null, 'Race', h('span', { class: 'sub' }, 'The same task, several agents, side by side')), compare),
    h('div', { class: 'scroll' }, asked, approval, box, comparison, result));
  const draw = async () => {
    if (!here()) return;
    try {
      race = await api('GET', url);
      if (!here()) return;
      asked.textContent = race.prompt;
      box.replaceChildren(...race.sessions.map((s) => h('div', { class: 'card' },
        h('h3', null, h('span', { class: `dot ${dotClass(s)}` }), ` ${s.agent_label}${s.model ? ` · ${s.model}` : ''}${s.profile ? ' · ' + s.profile : ''}`),
        h('p', null, `${stateWord(s)} · ${s.usage.input_tokens + s.usage.output_tokens} tokens${s.usage.cost_usd ? ` · $${s.usage.cost_usd.toFixed(4)}` : ''}`),
        h('div', { class: 'msg' }, s.last_message ? md(s.last_message) : s.last_error ? s.last_error.message : 'No answer yet.'),
        h('div', { class: 'acts' }, h('button', { class: 'btn', onclick: () => { location.hash = `#/s/${s.id}`; } }, 'Open')))));
      if (!window.CORTEX_DEMO && race.done && race.worktrees?.length) compare.classList.remove('hide');
      if (race.merge?.applied_sha) {
        comparison.replaceChildren();
        compare.disabled = true;
        result.replaceChildren(h('p', { class: 'note' }, `Applied at ${race.merge.applied_sha.slice(0, 12)}.`));
      }
      if (!race.done) setTimeout(draw, 1500);
    } catch (e) { toast(e); }
  };
  syncRaceApproval();
  draw();
}

function renderProfiles() {
  const content = h('div', { class: 'form' }, h('p', { role: 'status' }, 'Loading profiles…'));
  main.replaceChildren(
    h('header', { class: 'bar' }, h('button', { class: 'btn quiet only-phone', onclick: () => { location.hash = '#/'; } }, '‹ Back'), h('h1', null, 'Profiles')),
    h('div', { class: 'scroll' }, content));

  async function load() {
    try {
      const { profiles, allowed_keys, allowed_keys_by_agent, can_manage } = await api('GET', '/v1/profiles');
      const cards = profiles.map(({ name, agent, env, unavailable }) => {
        const remove = h('button', { class: 'btn danger', type: 'button', 'aria-label': 'Delete profile ' + name, onclick: async () => {
          remove.disabled = true;
          try { await api('DELETE', '/v1/profiles/' + encodeURIComponent(name)); await load(); }
          catch (error) { toast(error); remove.disabled = false; }
        } }, 'Delete');
        const body = unavailable
          ? h('p', null, 'Unavailable. This profile stays listed so it can be deleted, and it cannot start a session.')
          : h('ul', null, Object.entries(env || {}).map(([key, value]) => h('li', null, h('code', null, key), ' · ', value)));
        return h('div', { class: 'card' }, h('h3', null, name), h('p', null, agent), body, can_manage && remove);
      });
      const title = h('p', { class: 'note' }, 'Profiles store configuration folder paths and reject known credential shapes.');
      const detail = h('p', { class: 'note' }, 'A name or folder value is refused when it contains AKIA, ASIA, ghp_, github_pat_ or -----BEGIN in that case, or when sk- starts a token. Inside one path segment, a run of 32 or more letters, digits, plus signs, equals signs, underscores or hyphens is refused unless it is lowercase words joined by single hyphens. Across slashes, a run of 32 or more base64 characters is refused when it contains + or =, or when two or more slash parts mix capital letters with lowercase letters or digits. HOME changes everything the agent reads from its home directory. The agent can still use inherited settings to choose a login or endpoint.');
      content.replaceChildren(title, detail, h('p', { class: 'note' }, 'Allowed keys · ' + allowed_keys.join(', ')),
        ...(cards.length ? cards : [h('p', { class: 'note' }, 'No profiles yet.')]));
      if (can_manage) content.append(addProfileForm(allowed_keys, allowed_keys_by_agent, load));
    } catch (error) {
      content.replaceChildren(h('div', { class: 'card fail', role: 'alert' }, h('h3', null, error.message),
        error.fix && h('p', null, error.fix)));
    }
  }
  load();
}

function addProfileForm(keys, keysByAgent, reload) {
  const name = h('input', { type: 'text', required: true, autocapitalize: 'off', spellcheck: 'false' });
  const agent = h('select', { required: true }, h('option', { value: '' }, 'Select an agent'),
    state.agents.filter((a) => a.supports_profile).map((a) => h('option', { value: a.id }, a.label)));
  const fields = h('div', { class: 'form' });
  const chosenKeys = () => agent.value ? keysByAgent?.[agent.value] || keys : [];
  const drawFields = () => fields.replaceChildren(...chosenKeys().map((key) => h('label', null, key,
    h('input', { name: key, type: 'text', placeholder: '/path/to/config', autocapitalize: 'off', spellcheck: 'false' }))));
  agent.addEventListener('change', drawFields);
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save profile');
  const form = h('form', { class: 'form', onsubmit: async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      const data = new FormData(form);
      const env = Object.fromEntries(chosenKeys().map((key) => [key, data.get(key)]).filter(([, value]) => value));
      await api('PUT', '/v1/profiles/' + encodeURIComponent(name.value.trim()), { agent: agent.value, env });
      await reload();
    } catch (error) { toast(error); }
    finally { save.disabled = false; }
  } }, h('h2', null, 'Add profile'), h('label', null, 'Name', name), h('label', null, 'Agent', agent),
  fields, save);
  return form;
}

const planState = {
  ready: 'Ready to run', running: 'Running', cancelled: 'Cancelled', done: 'Done',
  waiting: 'Waiting', needs_attention: 'Needs approval', failed: 'Failed', blocked: 'Blocked',
  idle: 'Ready', closed: 'Closed',
};
const planPath = (id) => `/v1/plans/${encodeURIComponent(id)}`;
const sessionLink = (id) => `#/s/${encodeURIComponent(id)}`;
let stopPlanView;

function planHeader(title, back, action) {
  return h('header', { class: 'bar' },
    h('a', { class: 'plan-back', href: back }, back === '#/' ? '‹ Sessions' : '‹ Plans'),
    h('h1', null, title), action);
}

async function renderPlans() {
  const list = h('div', { class: 'scroll plan-body' }, h('p', { class: 'note' }, 'Loading plans…'));
  main.replaceChildren(planHeader('Plans', '#/', h('a', { href: '#/plans/new' }, 'New plan')), list);
  try {
    const { plans } = await api('GET', '/v1/plans');
    list.replaceChildren(plans.length ? h('ul', { class: 'plan-steps' }, plans.map((plan) => h('li', { class: 'card' },
      h('h3', null, h('a', { href: `#/plan/${encodeURIComponent(plan.id)}` }, plan.title)),
      h('p', null, planState[plan.status])))) : h('p', { class: 'note' }, 'No plans yet.'));
  } catch (err) { list.replaceChildren(h('p', { class: 'note', role: 'alert' }, err.message)); }
}

function svgElement(name, attrs = {}, ...children) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  element.append(...children);
  return element;
}

function drawPlanGraph({ nodes, edges }) {
  if (!nodes.length) return h('p', { class: 'note' }, 'Sessions appear here as they start.');
  const depths = new Map();
  const rows = new Map();
  const position = new Map();
  for (const { from, to } of edges) {
    depths.set(to, Math.max(depths.get(to) || 0, (depths.get(from) || 0) + 1));
  }
  let width = 0, height = 0;
  for (const { id } of nodes) {
    const column = depths.get(id) || 0;
    const row = rows.get(column) || 0;
    const x = 10 + 206 * column, y = 10 + 72 * row;
    rows.set(column, row + 1);
    position.set(id, { x, y });
    width = Math.max(width, x + 180);
    height = Math.max(height, y + 64);
  }

  const svg = svgElement('svg', { class: 'plan-graph', width, height, 'aria-label': 'Plan session graph', role: 'group' },
    svgElement('defs', {}, svgElement('marker', { id: 'plan-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto' },
      svgElement('path', { class: 'plan-arrow', d: 'M0 0 L10 5 L0 10 Z' }))));
  for (const { from, to } of edges) {
    const a = position.get(from), b = position.get(to);
    const x = a.x + 170, y = a.y + 26;
    const endX = b.x, endY = b.y + 26;
    const middle = (x + endX) / 2;
    svg.append(svgElement('path', { class: 'plan-edge', d: `M${x} ${y} C${middle} ${y} ${middle} ${endY} ${endX} ${endY}`,
      'marker-end': 'url(#plan-arrow)', 'aria-hidden': 'true' }));
  }
  for (const node of nodes) {
    const { x, y } = position.get(node.id);
    let state = node.state === 'waiting' ? 'needs_attention' : node.state;
    if (state === 'idle') state = ({ completed: 'done', failed: 'failed' })[node.last_turn] || 'idle';
    const title = Array.from(node.title);
    const titleText = title.length > 19 ? title.slice(0, 18).join('') + '…' : node.title;
    const text = (line, top, value) => svgElement('text', { x: x + 10, y: y + top, class: line }, value);
    svg.append(svgElement('a', { class: `plan-node ${state}`, href: sessionLink(node.id), 'aria-label': `${node.title}, ${planState[state]}` },
      svgElement('title', {}, node.title),
      svgElement('rect', { x, y, width: 170, height: 52, rx: 8 }),
      text('plan-node-title', 21, titleText), text('plan-node-state', 40, planState[state])));
  }
  return h('div', { class: 'plan-graph-scroll' }, svg);
}

function renderPlan(id) {
  const title = h('span', null, 'Plan');
  const status = h('p', { class: 'note', role: 'status' }, 'Loading plan…');
  const content = h('div');
  const action = h('button', { class: 'btn hide' });
  const error = h('p', { class: 'note', role: 'status' });
  main.replaceChildren(planHeader(title, '#/plans', action), h('div', { class: 'scroll plan-body' }, status, error, content));

  let timer, stopped = false, snapshot = '', currentStatus;
  stopPlanView = () => { stopped = true; clearTimeout(timer); };
  action.addEventListener('click', async () => {
    action.disabled = true;
    try {
      await api('POST', `${planPath(id)}/${currentStatus === 'ready' ? 'run' : 'cancel'}`);
      clearTimeout(timer);
      await refreshPlan();
    } catch (err) { toast(err); }
    finally { action.disabled = false; }
  });

  let refreshingPlan;
  function refreshPlan() {
    refreshingPlan ||= (async () => {
      try {
        const [plan, graph] = await Promise.all([api('GET', planPath(id)), api('GET', `/v1/graph?plan=${encodeURIComponent(id)}`)]);
        if (stopped) return;
        error.textContent = '';
        const next = JSON.stringify([plan, graph]);
        if (next === snapshot) return;
        snapshot = next;
        title.textContent = plan.title;
        status.textContent = planState[plan.status];
        currentStatus = plan.status;
        action.classList.toggle('hide', currentStatus !== 'ready' && currentStatus !== 'running');
        action.textContent = currentStatus === 'ready' ? 'Run' : 'Cancel';
        content.replaceChildren(drawPlanGraph(graph),
          h('h2', { class: 'label' }, 'Steps'), h('ol', { class: 'plan-steps' }, plan.steps.map((step) =>
            h('li', { class: 'card' }, h('h3', null, step.session_id ? h('a', { href: sessionLink(step.session_id) }, step.title) : step.title),
              h('p', null, planState[step.state]), step.error ? h('p', null, step.error.message) : null))));
      } catch (err) {
        if (stopped) return;
        error.textContent = err.message;
        if (err.status === 404 || err.status === 403 || err.status === 401) stopPlanView();
      } finally {
        refreshingPlan = null;
        if (!stopped) timer = setTimeout(refreshPlan, 1000);
      }
    })();
    return refreshingPlan;
  }
  refreshPlan();
}

function renderPlanEditor() {
  const steps = [];
  let nextId = 0;
  let agents = state.agents.filter((agent) => agent.available);
  const items = h('ol', { class: 'plan-steps plan-editor-steps' });
  const title = h('input', { type: 'text', required: true, autofocus: true });
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save plan');

  function refreshPickers() {
    for (const step of steps) {
      step.remove.disabled = steps.length === 1;
      const others = steps.filter((other) => other !== step);
      step.pickers.replaceChildren(...(others.length ? others.map((other) => {
        const box = h('input', { type: 'checkbox', checked: step.after.has(other.id), onchange: (event) => {
          if (event.target.checked) step.after.add(other.id);
          else step.after.delete(other.id);
        } });
        return h('label', { class: 'check' }, box, other.title.value.trim() || other.id);
      }) : [h('p', { class: 'note' }, 'Add another step to set a dependency.')]));
    }
  }

  function fillAgents(select) {
    const selected = select.value;
    select.replaceChildren(...(agents.length ? agents.map((agent) => h('option', { value: agent.id }, agent.label)) : [h('option', { value: '' }, 'No agents detected')]));
    if (agents.some((agent) => agent.id === selected)) select.value = selected;
  }

  function addStep(focus = false) {
    const id = `step-${++nextId}`;
    const after = new Set();
    const title = h('input', { type: 'text', required: true, oninput: refreshPickers });
    const prompt = h('textarea', { required: true });
    const agent = h('select', { required: true });
    fillAgents(agent);
    const mode = h('select', null, ['ask', 'edits', 'full'].map((value) => h('option', { value }, value)));
    const cwd = h('input', { type: 'text', placeholder: 'Host working directory', list: 'plan-folders', autocapitalize: 'off', spellcheck: 'false' });
    const worktree = h('input', { type: 'checkbox' });
    const pickers = h('div');
    const remove = h('button', { class: 'btn quiet', type: 'button', onclick: () => {
      steps.splice(steps.findIndex((step) => step.id === id), 1);
      for (const step of steps) step.after.delete(id);
      row.remove();
      refreshPickers();
    } }, 'Remove step');
    const row = h('li', { class: 'card plan-editor-step' },
      h('label', null, 'Step title', title),
      h('div', { class: 'pair' }, h('label', null, 'Agent', agent), h('label', null, 'Approval mode', mode)),
      h('label', null, 'Prompt', prompt), h('label', null, 'Folder (optional)', cwd),
      h('label', { class: 'check' }, worktree, 'Own worktree'),
      h('fieldset', null, h('legend', null, 'Run after'), pickers), remove);
    steps.push({ id, after, title, prompt, agent, mode, cwd, worktree, pickers, remove });
    items.append(row);
    refreshPickers();
    if (focus) title.focus();
  }
  addStep();
  if (!agents.length) api('GET', '/v1/agents').then(({ agents: found }) => {
    agents = found.filter((agent) => agent.available);
    for (const step of steps) fillAgents(step.agent);
  }).catch(toast);

  const recent = [...new Set(state.sessions.filter((session) => !session.peer).map((session) => session.cwd))].slice(0, 12);
  const form = h('form', { class: 'form', onsubmit: async (event) => {
    event.preventDefault();
    save.disabled = true;
    try {
      const plan = await api('POST', '/v1/plans', {
        title: title.value.trim(),
        steps: steps.map((step) => ({
          id: step.id, title: step.title.value.trim(), agent: step.agent.value, mode: step.mode.value,
          prompt: step.prompt.value, cwd: step.cwd.value.trim() || undefined, worktree: step.worktree.checked, after: [...step.after],
        })),
      });
      if (route().name === 'plans' && route().id === 'new') location.hash = `#/plan/${encodeURIComponent(plan.id)}`;
    } catch (err) { toast(err); }
    finally { save.disabled = false; }
  } },
  h('label', null, 'Plan title', title), h('datalist', { id: 'plan-folders' }, recent.map((value) => h('option', { value }))), items,
  h('button', { class: 'btn', type: 'button', onclick: () => addStep(true) }, 'Add step'), h('div', { class: 'submit' }, save));
  main.replaceChildren(planHeader('New plan', '#/plans'), h('div', { class: 'scroll' }, form));
}

function switchHost(url) {
  store.set(activeKey, url);
  const address = url === localOrigin ? location.pathname : location.pathname + '?host=' + encodeURIComponent(url);
  history.replaceState(null, '', address);
  location.reload();
}

async function addPairing(link, name) {
  const url = new URL(link);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.pathname !== '/') {
    throw new Error('Enter a browser pairing link from the host.');
  }
  const fragment = new URLSearchParams(url.hash.slice(1));
  let token = fragment.get('token');
  if (!token && fragment.get('pair')) {
    ({ token } = await api('POST', '/v1/pair', { code: fragment.get('pair') }, '', { url: url.origin }));
  }
  if (!token) throw new Error('Enter a browser pairing link from the host.');
  await acceptPairing({ name: name || url.host, url: url.origin, token });
  switchHost(url.origin);
}

async function acceptPairing(pairing) {
  const commit = () => rememberPairing(pairing);
  if (pairing.url !== localOrigin || (store.get('cortex.token') ?? '') === pairing.token) {
    commit();
    return;
  }
  // onClean commits the new token only after the old worker record is disarmed or gone.
  // A failed disarm write throws before that and leaves the page token unchanged.
  const issue = await cleanNotifications(pairing.token, commit);
  if (issue) throw issue;
}

function renderHosts() {
  const target = main || $app;
  const rows = pairings.map((pairing) => {
    const status = h('p', { class: 'note', role: 'status' }, 'Checking…');
    api('GET', '/v1', undefined, pairing.token, { url: pairing.url, signal: AbortSignal.timeout(3000) })
      .then((info) => { status.textContent = `Reachable · ${info.counts.pending_permissions} local pending approvals`; })
      .catch((error) => {
        status.textContent = error.status
          ? `Reachable · ${error.status === 401 ? 'Pairing refused' : 'Approvals unavailable'}`
          : 'Unreachable';
      });
    return h('div', { class: 'card' }, h('h3', null, pairing.name), h('p', null, pairing.url), status,
      pairing.url === active?.url ? h('p', null, 'Active') : h('button', { class: 'btn', onclick: () => switchHost(pairing.url) }, 'Switch'));
  });
  const link = h('input', { type: 'url', required: true, autocomplete: 'off', spellcheck: 'false' });
  const name = h('input', { type: 'text', autocomplete: 'off' });
  const error = h('p', { class: 'note', role: 'alert' });
  const add = h('button', { class: 'btn primary', type: 'submit' }, 'Add host');
  const form = h('form', { class: 'form', onsubmit: async (ev) => {
    ev.preventDefault();
    add.disabled = true;
    try { await addPairing(link.value.trim(), name.value.trim()); }
    catch (err) { error.textContent = err.message; }
    finally { add.disabled = false; }
  } }, h('label', null, 'Name (optional)', name), h('label', null, 'Browser pairing link', link), add, error);
  target.replaceChildren(h('header', { class: 'bar' },
    h('a', { class: 'btn quiet', href: '#/' }, 'Back'), h('h1', null, 'Hosts')),
  h('div', { class: 'scroll' }, ...rows, form));
}

function renderDevices(adminOnly = false) {
  const items = h('div', { class: 'form' }, h('p', { class: 'note', role: 'status' }, 'Loading devices…'));
  const result = h('div', { class: 'form', 'aria-live': 'polite' });
  const pairButton = h('button', { class: 'btn primary', type: 'submit' }, 'Pair a device');
  const scopes = ['read', 'approve', 'control', 'admin', 'git', 'terminal'].map((scope) =>
    h('input', { type: 'checkbox', name: 'scope', value: scope, checked: (adminOnly ? ['admin'] : ['read', 'approve']).includes(scope) }));
  const name = h('input', { type: 'text', name: 'name' });

  async function load() {
    try {
      const { devices } = await api('GET', '/v1/devices');
      form.hidden = false;
      const cards = devices.map((device) => {
        const revoke = h('button', { class: 'btn danger', type: 'button', onclick: async () => {
          revoke.disabled = true;
          try { await api('DELETE', `/v1/devices/${encodeURIComponent(device.id)}`); await load(); }
          catch (err) { toast(err); revoke.disabled = false; }
        } }, 'Revoke');
        const unavailable = device.revocation_unavailable === true;
        const activity = unavailable
          ? 'Revocation unavailable'
          : device.revoked_at
            ? `Revoked ${new Date(device.revoked_at).toLocaleString()}`
            : `Last seen ${new Date(device.last_seen_at).toLocaleString()}`;
        return h('div', { class: 'card' }, h('h3', null, device.name),
          h('p', null, device.scopes.join(', ') || 'No scopes'), h('p', null, activity),
          unavailable || !device.revoked_at ? revoke : null);
      });
      items.replaceChildren(...(cards.length ? cards : [h('p', { class: 'note' }, 'No paired devices yet.')]));
    } catch (err) {
      form.hidden = true;
      items.replaceChildren(h('div', { class: 'card fail', role: 'alert' }, h('h3', null, err.message), err.fix && h('p', null, err.fix)));
    }
  }

  const form = h('form', { class: 'form device-form', hidden: true, onsubmit: async (event) => {
    event.preventDefault();
    pairButton.disabled = true;
    try {
      const invite = await api('POST', '/v1/devices/pairings', { name: name.value, scopes: scopes.filter((input) => input.checked).map((input) => input.value) });
      result.replaceChildren(
        h('img', { class: 'pair-qr', width: 256, height: 256, alt: 'Phone pairing QR', src: `data:image/svg+xml,${encodeURIComponent(invite.qr_svg)}` }),
        h('p', { class: 'note' }, `Use one link before ${new Date(invite.expires_at).toLocaleTimeString()}.`),
        invite.browser_url.startsWith('http:') && h('p', { class: 'note' }, 'Use an HTTPS host address when pairing over a network. HTTP sends the pairing code, device token and host traffic in plaintext.'),
        h('label', null, 'Phone link', h('input', { type: 'text', readonly: true, value: invite.phone_url })),
        h('label', null, 'Browser link', h('input', { type: 'text', readonly: true, value: invite.browser_url })));
    } catch (err) { toast(err); }
    finally { pairButton.disabled = false; }
  } }, h('label', null, 'Device name', name),
  h('fieldset', null, h('legend', null, 'Scopes'), scopes.map((input) => h('label', { class: 'check' }, input, input.value))),
  h('p', { class: 'note' }, 'Control grants host-account trust. It can start agents and run in full mode. Approve can allow requested agent actions. Terminal runs a shell as the host account. It can read that account’s files and owner credentials. Revoking this device invalidates its device token.'),
  pairButton);

  main.replaceChildren(h('header', { class: 'bar' },
    adminOnly ? h('a', { class: 'btn quiet', href: '#/hosts' }, 'Hosts')
      : h('a', { class: 'btn quiet', href: '#/' }, 'Back'),
    adminOnly && onThisHost() && h('button', { class: 'btn quiet', onclick: async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await cleanNotifications('', (failure) => {
          if (failure) throw failure;
          rememberPairing(localPairing(''));
        });
        location.reload();
      } catch (err) { toast(err); }
      finally { button.disabled = false; }
    } }, 'Switch token'),
    h('h1', null, 'Devices'),
    adminOnly && limitedView?.terminal && h('a', { class: 'btn quiet terminal-link', href: '#/terminal' }, 'Terminal')),
  h('div', { class: 'scroll' }, form, result, items));
  load();
}

function renderTerminal(sessionId) {
  const ctl = new AbortController();
  stopTerminal = () => ctl.abort();
  const slot = h('div', { class: 'scroll' }, h('p', { role: 'status' }, 'Loading terminal…'));
  const back = sessionId ? `#/s/${sessionId}` : limitedView?.admin ? '#/devices' : limitedView ? '#/hosts' : '#/';
  const home = h('a', { class: 'btn quiet terminal-link', href: back }, sessionId ? 'Session' : back === '#/hosts' ? 'Hosts' : 'Back');
  main.replaceChildren(h('header', { class: 'bar' }, home,
    h('h1', null, 'Terminal', sessionId && h('span', { class: 'sub' }, state.sessions.find((s) => s.id === sessionId)?.title))), slot);
  import('./terminal-view.js').then(({ terminalView }) => {
    if (!ctl.signal.aborted) slot.replaceWith(terminalView({ h, api, sse, sessionId, signal: ctl.signal }));
  }).catch((err) => { if (!ctl.signal.aborted) slot.textContent = err.message; });
}

function renderMain() {
  stopPlanView?.();
  stopPlanView = null;
  syncRaceApproval = null;
  const r = route();
  stopTerminal?.();
  stopTerminal = null;
  if (limitedView) {
    if (r.name === 'hosts') renderHosts();
    else if (limitedView.terminal && (r.name === 'terminal' || !limitedView.admin)) renderTerminal();
    else renderDevices(true);
    return;
  }
  $app.classList.toggle('detail', r.name !== 'home');
  if (r.name !== 's') { state.timeline?.stop(); state.timeline = null; }
  if (r.name === 's') renderSession(r.id);
  else if (r.name === 'approval' && /^ses_[a-f0-9]{12}$/.test(r.id) && /^perm_[a-f0-9]{12}$/.test(r.permission)) {
    renderApproval(r.id, r.permission);
  } else if (r.name === 'new' && !demo) renderNew();
  else if (r.name === 'race') renderRace(r.id);
  else if (r.name === 'profiles' && !demo) renderProfiles();
  else if (r.name === 'devices' && !demo) renderDevices();
  else if (r.name === 'plans' && !demo) r.id === 'new' ? renderPlanEditor() : renderPlans();
  else if (r.name === 'plan' && r.id && !demo) renderPlan(r.id);
  else if (r.name === 'hosts' && !demo) renderHosts();
  else if (r.name === 'terminal' && !demo) renderTerminal(r.id);
  else main.replaceChildren(h('div', { class: 'empty' }, h('h2', null, demo ? 'Pick a recorded session' : 'Pick a session, or start one'), h('p', null, typeof window !== 'undefined' && window.CORTEX_DEMO
    ? 'This page replays a saved session. No agent runs or receives input from the replay.'
    : 'Vendor programs use their own login on this machine. When the built-in loop sends a turn, it uses the model server selected for the session.')));
  renderSide();
}

let refreshing = null;
function refresh() {
  refreshing ||= (async () => {
    try {
      const [info, sessions, perms] = await Promise.all([api('GET', '/v1'), api('GET', '/v1/sessions'), api('GET', '/v1/permissions')]);
      state.info = info; state.sessions = sessions.sessions; state.permissions = perms.permissions;
      if (route().name === 'approval') renderMain();
      else renderSide();
      syncRaceApproval?.();
    } finally { refreshing = null; }
  })();
  return refreshing;
}

function askToken(message, retryCleanup = false) {
  const input = h('input', { type: 'text', name: 'token', required: true, autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', 'aria-label': 'Host token' });
  $app.replaceChildren(h('form', { class: 'form scroll', onsubmit: async (e) => {
    e.preventDefault();
    const next = input.value.trim();
    try {
      await acceptPairing(localPairing(next));
      switchHost(localOrigin);
    } catch (err) {
      const saved = (store.get('cortex.token') ?? '') === next;
      askToken(saved ? 'Pairing saved. Open notification settings to reconnect notifications.' : err.message, saved);
    }
  } },
    h('div', { class: 'empty' }, h('h2', null, 'Connect to this host'), h('p', null, message || 'Paste the host token. From a checkout on the host machine, run `node packages/host/src/cli.js url` and open the address it prints. When the package bin is on PATH, that command is `cortex-host url`.')),
    h('label', null, 'Host token', input), h('button', { class: 'btn primary', type: 'submit' }, 'Connect'),
    retryCleanup && h('button', { class: 'btn', type: 'button', onclick: async (event) => {
      event.currentTarget.disabled = true;
      try {
        const issue = await cleanNotifications('');
        askToken(issue?.message, Boolean(issue));
      } catch (err) { askToken(err.message, true); }
    } }, 'Retry notification cleanup'),
    h('a', { class: 'btn quiet', href: '#/hosts' }, 'Hosts')));
}

async function toggleTabAlerts() {
  try {
    tabAlerts = !tabAlerts && (window.Notification.permission === 'granted' ||
      await window.Notification.requestPermission() === 'granted');
    store.set('cortex.alerts', tabAlerts ? 'on' : '');
    renderSide();
  } catch (err) { toast(err); }
}

async function alertInHiddenTab(title) {
  if (demo || !tabAlerts || !document.hidden || !('Notification' in window) || window.Notification.permission !== 'granted') return;
  const token = state.token;
  if (onThisHost()) {
    try {
      const { pushActive } = await import('./push-settings.js');
      if (await pushActive(token, (method, path) => api(method, path, undefined, token, { signal: globalThis.AbortSignal?.timeout?.(2000) }))) return;
    } catch { /* Keep explicitly enabled tab alerts working when the push settings are unavailable. */ }
  }
  if (!tabAlerts || !document.hidden || state.token !== token || (onThisHost() && (store.get('cortex.token') ?? token) !== token)) return;
  try { new window.Notification('An agent needs you', { body: title }); } catch { /* Some browsers permit only worker notifications. */ }
}

async function boot(message, retryCleanup = false) {
  const showBootMessage = () => { if (message) toast(new Error(message)); };
  if (!state.token) {
    if (route().name === 'hosts') {
      renderHosts();
      showBootMessage();
      return;
    }
    return askToken(message, retryCleanup);
  }
  const options = onThisHost() ? { signal: globalThis.AbortSignal?.timeout(3000) } : undefined;
  try { state.info = await api('GET', '/v1', undefined, state.token, options); }
  catch (err) {
    if (err.status === 403 && !demo) {
      const can = (path) => api('GET', path, undefined, state.token, { signal: globalThis.AbortSignal?.timeout(3000) }).then(() => true, () => false);
      const [admin, terminal] = await Promise.all([can('/v1/devices'), can('/v1/terminals')]);
      if (admin || terminal) {
        limitedView = { admin, terminal };
        main = h('main', { class: 'pane mainpane standalone' });
        $app.classList.add('detail');
        $app.replaceChildren(main);
        renderMain();
        showBootMessage();
        return;
      }
    }
    if (route().name === 'hosts') {
      renderHosts();
      showBootMessage();
      return;
    }
    askToken(err.status === 401 ? 'That token was not accepted. Ask for a new pairing link or paste the owner token from `cortex-host token`.' : `${err.message} ${err.fix || ''}`, retryCleanup);
    showBootMessage();
    return;
  }
  if (!onThisHost() && !new URLSearchParams(location.search).has('host')) {
    history.replaceState(null, '', location.pathname + '?host=' + encodeURIComponent(active.url) + location.hash);
  }
  side = h('aside', { class: 'pane side' }); main = h('main', { class: 'pane mainpane' });
  $app.replaceChildren(side, main);
  api('GET', '/v1/agents').then((r) => { state.agents = r.agents; if (['new', 'profiles'].includes(route().name)) renderMain(); }).catch(() => {});
  // A token-switch error is shown before refresh, and again after the view is replaced.
  if (message) {
    renderMain();
    showBootMessage();
  }
  await refresh(); renderMain();
  showBootMessage();
  let timer = null;
  follow(() => '/v1/events', (ev) => {
    if (ev.type === '_ready') { refresh(); return; }
    if (ev.type === 'permission.requested') void alertInHiddenTab(ev.data.title);
    clearTimeout(timer); timer = setTimeout(refresh, 120);
  });
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) {
      if (e.key === 'Escape') document.activeElement.blur();
      return;
    }
    const open = state.sessions.filter((x) => x.state !== 'closed'); const at = open.findIndex((x) => x.id === route().id);
    if (e.key === 'n' && !demo) { e.preventDefault(); location.hash = '#/new'; }
    else if (e.key === 'j' && open.length) location.hash = `#/s/${open[Math.min(open.length - 1, at + 1)].id}`;
    else if (e.key === 'k' && open.length) location.hash = `#/s/${open[Math.max(0, at - 1)].id}`;
    else if (e.key === '/') { e.preventDefault(); document.querySelector('.composer textarea, .form textarea')?.focus(); }
    else if (e.key === 'Escape') location.hash = '#/';
  });
  if (!demo && onThisHost()) {
    const token = state.token;
    const worker = registerWorker();
    import('./push-settings.js').then(({ pushSettings }) => {
      notificationSettings = pushSettings({
        h, token, worker, api: (method, path, body, credential = token) => api(method, path, body, credential, { url: localOrigin }),
        isCurrent: () => onThisHost() && (store.get('cortex.token') ?? state.token) === token,
      });
      renderSide();
    }).catch(toast);
  } else if (!demo) registerWorker();
}

async function cleanNotifications(keepToken, commit) {
  if (!('indexedDB' in window)) {
    commit?.();
    return;
  }
  const localToken = () => store.get('cortex.token') ?? (onThisHost() ? state.token : '');
  const expected = localToken();
  const isCurrent = () => localToken() === expected;
  const { resetPushSettings } = await import('./push-settings.js');
  let committed = false;
  const issue = await resetPushSettings({
    api: (method, path, body, credential) => api(method, path, body, credential, { url: localOrigin }),
    keepToken, currentToken: expected, isCurrent, onClean: (failure) => {
      commit?.(failure);
      committed = Boolean(commit);
    },
  });
  if (!committed && !isCurrent()) throw new Error('The host token changed in another window. Reload and try again.');
  return issue;
}

async function open() {
  if (demo) return boot();
  let issue, message;
  const fragment = location.hash;
  try {
    if (fragment.startsWith('#pair=') || fragment.startsWith('#token=')) {
      history.replaceState(null, '', location.pathname + location.search);
      const next = fragment.startsWith('#pair=')
        ? (await api('POST', '/v1/pair', { code: decodeURIComponent(fragment.slice(6)) }, '', { url: localOrigin })).token
        : decodeURIComponent(fragment.slice(7));
      if (next) {
        try { await acceptPairing(localPairing(next)); }
        catch (err) {
          if ((store.get('cortex.token') ?? '') === next) {
            return boot('Pairing saved. Open notification settings to reconnect notifications.', true);
          }
          return boot(err.message, false);
        }
        history.replaceState(null, '', location.pathname);
      }
    } else if (onThisHost()) {
      issue = await cleanNotifications(state.token);
    }
  } catch (err) { message = [err.message, err.fix].filter(Boolean).join(' '); }
  return boot(issue?.message || message, Boolean(issue));
}

addEventListener('hashchange', () => {
  if (!demo && /^#(?:pair|token)=/.test(location.hash)) location.reload();
  else if (side || limitedView) renderMain();
  else if (route().name === 'hosts' && !demo) renderHosts();
  else askToken();
});
addEventListener('storage', (event) => {
  if (demo) return;
  if (event.key === 'cortex.alerts') {
    tabAlerts = event.newValue === 'on';
    renderSide();
  }
  if (event.key === activeKey && event.newValue !== active?.url && route().name === 'home' && !location.search) location.reload();
  else if (event.key === pairingsKey && event.newValue !== JSON.stringify(pairings)) location.reload();
  else if (event.key === 'cortex.token' && onThisHost() && event.newValue !== state.token) location.reload();
});
let worker;
function registerWorker(beforeConnect = false) {
  if (window.CORTEX_DEMO || !window.isSecureContext) return;
  if (beforeConnect && navigator.userAgentData?.platform !== 'Android' && !/\bAndroid\b/.test(navigator.userAgent || '')) return;
  worker ??= navigator.serviceWorker?.register('/sw.js', { type: 'module' });
  worker?.catch(() => {});
  return worker;
}

// Android needs the installable shell on the connect screen. Other browsers wait for boot.
registerWorker(true);
open();
