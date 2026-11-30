// Replay the saved session in this page. The browser app’s /v1 calls are answered here,
// step by step, from the recording.
(() => {
  const R = window.CORTEX_RECORDING;
  window.CORTEX_DEMO = true;
  // Light unless the person chose dark on this site, the same rule as the page around the replay.
  try { localStorage.setItem('cortex.token', 'recording'); localStorage.setItem('cortex.theme', localStorage.getItem('cortex.theme') === 'dark' ? 'dark' : 'light'); } catch { /* private mode */ }
  if (!location.hash || location.hash === '#/') location.hash = `#/s/${R.edit}`;

  const all = R.events[R.edit];
  const last = all[all.length - 1].seq;
  const gates = all.filter((e) => e.type === 'permission.requested').map((e) => e.seq);
  const editDone = all.find((e) => e.type === 'tool.completed' && e.seq > gates[0])?.seq ?? last;
  let shown = gates[0];      // the last event the page has been given: the replay opens on the first approval
  let refusal = null;
  const streams = new Set();
  const enc = new TextEncoder();

  const wire = (ev) => `id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const refuse = () => json({ error: { code: 'recording', message: 'This is a recording, so nothing can be started or sent here.', fix: 'Run Cortex on your own machine to do that.' } }, 409);
  const pending = () => (refusal ? [] : all.filter((e) => e.type === 'permission.requested' && e.seq === shown).map((e) => e.data));
  const visible = (id) => id === R.edit
    ? [...all.filter((e) => e.seq <= (refusal?.at ?? shown)), ...(refusal?.events || [])]
    : R.events[id] || [];
  const view = (s) => {
    if (s.id !== R.edit) return s;
    const done = shown >= last && !refusal;
    const waiting = pending().length;
    return { ...s, seq: shown, state: done || refusal ? 'idle' : waiting ? 'waiting' : 'running', pending_permissions: waiting,
      last_message: done ? s.last_message : null, last_turn: done ? s.last_turn : null, usage: done ? s.usage : null };
  };
  const sessions = () => R.sessions.map(view);
  const info = () => {
    const list = sessions();
    return { ...R.info, counts: { sessions: list.length, running: list.filter((s) => s.state === 'running').length, waiting: list.filter((s) => s.state === 'waiting').length, pending_permissions: pending().length } };
  };
  const give = (ev) => { shown = ev.seq; for (const s of streams) if (!s.id || s.id === R.edit) s.push(ev); };
  async function play(to) {
    for (const ev of all.filter((e) => e.seq > shown && e.seq <= to)) {
      await new Promise((ok) => setTimeout(ok, ev.type === 'message.completed' ? 1100 : 500));
      if (refusal) return;
      give(ev);
    }
  }
  function decide(id, decision) {
    const asked = pending().find((p) => p.id === id);
    if (!asked) return json({ error: { code: 'not_pending', message: 'That approval was already answered.', fix: 'Nothing to do.' } }, 409);
    if (decision === 'deny') {
      // The recorded person allowed this, so the recording has nothing after a refusal. Say so and stop.
      const at = shown;
      const ts = new Date().toISOString();
      refusal = { at, events: [
        { seq: at + 1, ts, type: 'permission.resolved', data: { id, tool: asked.tool, decision: 'deny', note: null } },
        { seq: at + 2, ts, type: 'turn.failed', data: { code: 'recording_ends', message: 'The recorded session allowed this, so the recording stops here. Nothing was sent to an agent.', fix: 'Press "Start over" to replay it.' } },
      ] };
      for (const event of refusal.events) give(event);
    } else {
      play(gates.find((g) => g > shown) ?? last);
    }
    return json(asked);
  }
  function stream(id, after, signal) {
    let sub;
    const body = new ReadableStream({
      start(ctl) {
        const push = (ev) => { try { ctl.enqueue(enc.encode(wire(ev))); } catch { /* the page stopped listening */ } };
        if (id) for (const ev of visible(id)) if (ev.seq > after) push(ev);
        ctl.enqueue(enc.encode(': ready\n\n'));
        sub = { id, push }; streams.add(sub);
        signal?.addEventListener('abort', () => { streams.delete(sub); try { ctl.close(); } catch { /* already closed */ } });
      },
      cancel() { streams.delete(sub); },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }

  const real = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (url.pathname !== '/v1' && !url.pathname.startsWith('/v1/')) return real(input, init);
    const method = (init.method || 'GET').toUpperCase();
    const [, , kind, id, part] = url.pathname.split('/');
    const wantsStream = String(new Headers(init.headers || {}).get('accept') || '').includes('text/event-stream');
    if (method === 'POST' && kind === 'permissions' && id) return decide(id, JSON.parse(init.body || '{}').decision);
    if (method !== 'GET') return refuse();
    if (!kind) return json(info());
    if (kind === 'agents') return json({ agents: R.agents });
    if (kind === 'permissions') return json({ permissions: pending() });
    if (kind === 'events') return stream(null, 0, init.signal);
    if (kind === 'races') return json(id ? R.race : { races: [R.race] });
    if (kind === 'sessions' && !id) return json({ sessions: sessions() });
    const session = R.sessions.find((s) => s.id === id);
    if (kind !== 'sessions' || !session) return json({ error: { code: 'not_found', message: 'That is not in the recording.', fix: 'Go back to the list.' } }, 404);
    if (!part) return json(view(session));
    if (part === 'changes') return json((refusal?.at ?? shown) >= editDone ? R.changes : { ...R.changes, summary: 'Nothing has changed since the last commit.', files: [], patch: '', truncated: false });
    if (part === 'events') {
      const after = Number(url.searchParams.get('after') || 0);
      if (wantsStream) return stream(id, after, init.signal);
      const events = visible(id).filter((e) => e.seq > after);
      return json({ events, next_after: events.length ? events[events.length - 1].seq : after });
    }
    return refuse();
  };

  addEventListener('DOMContentLoaded', () => {
    if (window.top !== window.self) document.body.classList.add('framed');
    document.getElementById('again')?.addEventListener('click', () => { location.hash = `#/s/${R.edit}`; location.reload(); });
  });
})();
