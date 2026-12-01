import { parseTerminal, terminalGrid, terminalReplayState } from './terminal-grid.js';

const keys = {
  Escape: '\x1b', Enter: '\r', Backspace: '\x7f', Tab: '\t',
};
const touchKeys = [
  ['Esc', 'Escape', keys.Escape], ['Tab', 'Tab', keys.Tab], ['Ctrl-C', 'Control-C', '\x03'],
  ['←', 'Left arrow', 'ArrowLeft'], ['↑', 'Up arrow', 'ArrowUp'],
  ['↓', 'Down arrow', 'ArrowDown'], ['→', 'Right arrow', 'ArrowRight'],
];
const themeColors = [
  'var(--bg)', 'var(--danger)', 'var(--success)', 'var(--warning)', 'var(--accent)',
  'color-mix(in srgb, var(--danger) 50%, var(--accent))',
  'color-mix(in srgb, var(--success) 50%, var(--accent))', 'var(--ink-muted)',
  'var(--border-strong)', 'color-mix(in srgb, var(--danger) 75%, var(--ink))',
  'color-mix(in srgb, var(--success) 75%, var(--ink))', 'color-mix(in srgb, var(--warning) 75%, var(--ink))',
  'color-mix(in srgb, var(--accent) 75%, var(--ink))',
  'color-mix(in srgb, var(--danger) 60%, var(--accent))',
  'color-mix(in srgb, var(--success) 60%, var(--accent))', 'var(--ink)',
];
function color(n) {
  if (n < 16) return themeColors[n];
  if (n >= 232) {
    const gray = 8 + 10 * (n - 232);
    return `rgb(${gray} ${gray} ${gray})`;
  }
  const i = n - 16;
  const levels = [0, 95, 135, 175, 215, 255];
  return `rgb(${levels[Math.floor(i / 36)]} ${levels[Math.floor(i / 6) % 6]} ${levels[i % 6]})`;
}

function lineNodes(h, row, cursor) {
  const runs = [];
  for (const [index, cell] of row.entries()) {
    const { fg, bg, text } = cell || { fg: null, bg: null, text: ' ' };
    const caret = index === cursor;
    const last = runs.at(-1);
    if (!caret && last && !last.caret && last.fg === fg && last.bg === bg) last.text += text;
    else runs.push({ text, fg, bg, caret });
  }
  return runs.map(({ text, fg, bg, caret }) => {
    const span = h('span', { class: caret ? 'terminal-cursor' : null }, text);
    if (fg !== null) span.style.color = color(fg);
    if (bg !== null) span.style.backgroundColor = color(bg);
    return span;
  });
}

export function terminalView({ h, api, sse, sessionId, signal }) {
  const status = h('p', { class: 'note', role: 'status' }, 'Loading terminals…');
  const cwd = h('input', { required: true, placeholder: 'Folder on the host', 'aria-label': 'Folder on the host', spellcheck: 'false', autocapitalize: 'off' });
  const open = h('button', { class: 'btn primary', type: 'submit', disabled: true }, 'Open terminal');
  const select = h('select', { 'aria-label': 'Open terminals' });
  const close = h('button', { class: 'btn danger', type: 'button' }, 'Close terminal');
  const screen = h('pre', { class: 'terminal-screen', tabindex: 0, 'aria-label': 'Terminal output and keyboard input', 'aria-description': 'Press Shift+Tab to leave terminal keyboard input.' });
  const line = h('input', { 'aria-label': 'Terminal input', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const send = h('button', { class: 'btn primary', type: 'submit' }, 'Send');
  const reconnect = h('button', { class: 'btn quiet', type: 'button' }, 'Reconnect');
  const error = (e) => { if (!signal.aborted) status.textContent = [e.message, e.fix].filter(Boolean).join(' '); };
  let active, stream, frame, grid = terminalGrid(), terminals = [], writing = Promise.resolve();
  const path = (id, suffix = '') => `/v1/terminals/${encodeURIComponent(id)}${suffix}`;
  const keyData = (key) => key.startsWith('Arrow')
    ? `\x1b${grid.applicationCursor ? 'O' : '['}${{ ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' }[key]}`
    : keys[key];

  function paint() {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const children = grid.cells.flatMap((row, index) => [
        ...lineNodes(h, row, active && index === grid.y ? grid.x : -1),
        document.createTextNode(index < grid.rows - 1 ? '\n' : ''),
      ]);
      screen.replaceChildren(...children);
    });
  }

  const buttons = touchKeys.map(([text, label, data]) => h('button', {
    class: 'btn quiet', type: 'button', 'aria-label': label, onclick: () => write(data.startsWith('Arrow') ? keyData(data) : data),
  }, text));
  const interactive = () => active && (!active.state || active.state === 'open');
  function controls() {
    select.disabled = !terminals.length;
    close.disabled = reconnect.disabled = !active;
    line.disabled = send.disabled = !interactive();
    for (const key of buttons) key.disabled = !interactive();
  }

  function attach(id) {
    stream?.abort();
    active = terminals.find((terminal) => terminal.id === id);
    controls();
    select.value = active?.id || '';
    grid = terminalGrid(active?.cols || 80, active?.rows || 24);
    paint();
    if (!active) { status.textContent = 'No terminal selected.'; return; }
    if (!interactive()) {
      if (active.error) error(active.error);
      else status.textContent = 'The terminal is closing.';
      return;
    }
    const ctl = new AbortController();
    stream = ctl;
    status.textContent = 'Connecting…';
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    const decode = (data) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    (async () => {
      try {
        for await (const data of sse(path(id, '/output'), ctl.signal)) {
          if (ctl.signal.aborted) break;
          if (data?.type === '_ready') status.textContent = 'Connected.';
          else if (data?.encoding === 'base64' && typeof data.data === 'string') {
            if (data.state) {
              grid = terminalReplayState(grid, data.state);
              if (data.state.utf8Prefix) decoder.decode(decode(data.state.utf8Prefix), { stream: true });
            }
            const text = decoder.decode(decode(data.data), { stream: true });
            if (text) { grid = parseTerminal(grid, text); paint(); }
          }
        }
        if (!ctl.signal.aborted) status.textContent = 'Output disconnected. Reconnect or open a new terminal.';
      } catch (e) { if (!ctl.signal.aborted) error(e); }
    })();
  }

  function update(list, id) {
    terminals = list.filter((terminal) => !sessionId || terminal.session_id === sessionId);
    select.replaceChildren(h('option', { value: '' }, 'Select a terminal'),
      ...terminals.map((terminal) => h('option', { value: terminal.id }, `${terminal.cwd} (PID ${terminal.pid})`)));
    attach(id || terminals[0]?.id);
  }

  function write(data, done) {
    const id = active?.id;
    if (!interactive()) return;
    writing = writing.then(async () => {
      if (signal.aborted) return;
      await api('POST', path(id, '/input'), { data });
      if (active?.id === id && !signal.aborted) done?.();
    }).catch(error);
  }

  select.addEventListener('change', () => attach(select.value));
  reconnect.addEventListener('click', async () => {
    try {
      const { terminals: list } = await api('GET', '/v1/terminals');
      if (!signal.aborted) update(list, list.some(({ id }) => id === active?.id) ? active.id : undefined);
    } catch (e) { error(e); }
  });
  close.addEventListener('click', async () => {
    const id = active?.id;
    if (!id) return;
    close.disabled = true;
    try {
      await api('DELETE', path(id));
      if (!signal.aborted) update(terminals.filter((terminal) => terminal.id !== id), active?.id !== id ? active?.id : undefined);
    } catch (e) {
      if (!signal.aborted) {
        if (e.code === 'terminal_close_failed') {
          terminals = terminals.map((terminal) => terminal.id === id ? { ...terminal, state: 'close_failed', error: e } : terminal);
          if (active?.id === id) attach(id);
        } else error(e);
        controls();
      }
    }
  });
  screen.addEventListener('keydown', (event) => {
    if (event.isComposing || event.altKey || event.metaKey || (event.shiftKey && event.key === 'Tab')) return;
    const { key } = event;
    const data = event.ctrlKey ? { c: '\x03', d: '\x04' }[key.toLowerCase()]
      : Object.hasOwn(keys, key) || key.startsWith('Arrow') ? keyData(key) : [...key].length === 1 ? key : undefined;
    if (data === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    write(data);
  });
  const openForm = h('form', { class: 'terminal-controls', onsubmit: async (event) => {
    event.preventDefault();
    open.disabled = true;
    try {
      const terminal = await api('POST', '/v1/terminals', sessionId ? { session_id: sessionId } : { cwd: cwd.value });
      if (!signal.aborted) {
        update([...terminals, { ...terminal, session_id: sessionId }], terminal.id);
        if (matchMedia('(pointer: fine)').matches) screen.focus();
      }
    } catch (e) { error(e); }
    finally { open.disabled = false; }
  } }, !sessionId && cwd, open);
  const inputForm = h('form', { class: 'terminal-controls', onsubmit: (event) => {
    event.preventDefault();
    const value = line.value;
    send.disabled = true;
    write(value + '\r', () => { if (line.value === value) line.value = ''; });
    writing.finally(controls);
  } }, line, send);
  controls();
  api('GET', '/v1/terminals').then(({ terminals }) => {
    if (!signal.aborted) { open.disabled = false; update(terminals); }
  }).catch(error);
  signal.addEventListener('abort', () => {
    stream?.abort();
    if (frame !== undefined) cancelAnimationFrame(frame);
  }, { once: true });
  return h('div', { class: 'scroll terminal-view' }, openForm,
    h('div', { class: 'terminal-controls' }, select, reconnect, close), status, screen, inputForm,
    h('div', { class: 'terminal-controls terminal-keys' }, buttons));
}
