// A pure VT100 subset. State includes partial escape sequences across chunks.
const blank = (cols) => Array(cols).fill(null);
function screen(cols, rows) {
  return { x: 0, y: 0, wrap: false, fg: null, bg: null, cells: Array.from({ length: rows }, () => blank(cols)) };
}
export function terminalGrid(cols = 80, rows = 24) {
  return { cols, rows, ...screen(cols, rows), main: null, mode: 'text', sequence: '' };
}

function sgr(grid, args) {
  for (let i = 0; i < args.length; i++) {
    const n = args[i];
    if (n === 0) { grid.fg = null; grid.bg = null; }
    else if (n === 39) grid.fg = null;
    else if (n === 49) grid.bg = null;
    else if (n >= 30 && n <= 37) grid.fg = n - 30;
    else if (n >= 40 && n <= 47) grid.bg = n - 40;
    else if (n >= 90 && n <= 97) grid.fg = n - 90 + 8;
    else if (n >= 100 && n <= 107) grid.bg = n - 100 + 8;
    else if (n === 38 || n === 48) {
      if (args[i + 1] === 5) {
        const color = args[i + 2];
        if (color >= 0 && color <= 255) grid[n === 38 ? 'fg' : 'bg'] = color;
        i += 2;
      } else i += args[i + 1] === 2 ? 4 : 1;
    }
  }
}

function alternate(grid, on) {
  if (on && !grid.main) {
    const { x, y, wrap, fg, bg, cells } = grid;
    grid.main = { x, y, wrap, fg, bg, cells };
    Object.assign(grid, screen(grid.cols, grid.rows));
  } else if (!on && grid.main) {
    Object.assign(grid, { ...grid.main, main: null });
  }
}

function erase(grid, from, to) {
  const empty = grid.bg === null ? null : { text: ' ', fg: null, bg: grid.bg };
  for (let at = from; at <= to;) {
    const row = Math.floor(at / grid.cols);
    const nextRow = (row + 1) * grid.cols;
    grid.cells[row].fill(empty, at % grid.cols, Math.min(to + 1, nextRow) - row * grid.cols);
    at = nextRow;
  }
}

function csi(grid, params, command) {
  if ((command === 'h' || command === 'l') && /^\?(?:\d+;)*\d+$/.test(params)) {
    if (params.slice(1).split(';').some((flag) => ['47', '1047', '1049'].includes(flag))) alternate(grid, command === 'h');
    return;
  }
  if (!/^\d*(?:;\d*)*$/.test(params)) return;
  const args = params.split(';').map(Number);
  const [a, b] = args;
  const distance = a || 1;
  const { x, y, cols, rows } = grid;
  if (command === 'm') return sgr(grid, args);
  if ('ABCDHfJK'.includes(command)) grid.wrap = false;
  switch (command) {
    case 'A': grid.y = Math.max(0, y - distance); break;
    case 'B': grid.y = Math.min(rows - 1, y + distance); break;
    case 'C': grid.x = Math.min(cols - 1, x + distance); break;
    case 'D': grid.x = Math.max(0, x - distance); break;
    case 'H':
    case 'f': grid.y = Math.min(rows - 1, distance - 1); grid.x = Math.min(cols - 1, (b || 1) - 1); break;
    case 'J': {
      const at = y * cols + x;
      if (a === 0) erase(grid, at, rows * cols - 1);
      else if (a === 1) erase(grid, 0, at);
      else if (a === 2) erase(grid, 0, rows * cols - 1);
      break;
    }
    case 'K': {
      const start = y * cols;
      if (a === 0) erase(grid, start + x, start + cols - 1);
      else if (a === 1) erase(grid, start, start + x);
      else if (a === 2) erase(grid, start, start + cols - 1);
      break;
    }
  }
}

function nextLine(grid) {
  if (grid.y < grid.rows - 1) grid.y++;
  else { grid.cells.shift(); grid.cells.push(blank(grid.cols)); }
  grid.wrap = false;
}

function consume(grid, char) {
  const code = char.codePointAt(0);
  const { mode } = grid;
  if (mode === 'osc' || mode === 'string' || mode.endsWith('-escape')) {
    if (code === 0x9c || (mode.startsWith('osc') && code === 7) || (mode.endsWith('-escape') && char === '\\')) grid.mode = 'text';
    else if (code === 0x1b) grid.mode = mode.startsWith('osc') ? 'osc-escape' : 'string-escape';
    else if (mode.endsWith('-escape')) grid.mode = mode.split('-')[0];
    return;
  }
  if (code === 0x1b) { grid.mode = 'escape'; return; }
  if (code === 0x9b || (mode === 'escape' && char === '[')) { grid.mode = 'csi'; grid.sequence = ''; return; }
  if (code === 0x9d || (mode === 'escape' && char === ']')) { grid.mode = 'osc'; return; }
  if ([0x90, 0x98, 0x9e, 0x9f].includes(code) || (mode === 'escape' && 'PX^_'.includes(char))) { grid.mode = 'string'; return; }
  if (mode === 'escape' || mode === 'intermediate') {
    grid.mode = code >= 0x20 && code <= 0x2f ? 'intermediate' : 'text';
    return;
  }
  if (mode === 'csi' || mode === 'csi-discard') {
    if (code >= 0x40 && code <= 0x7e) {
      if (mode === 'csi') csi(grid, grid.sequence, char);
      grid.mode = 'text';
    } else if (code === 0x18 || code === 0x1a) grid.mode = 'text';
    else if (grid.sequence.length >= 128) grid.mode = 'csi-discard';
    else if (mode === 'csi') grid.sequence += char;
    return;
  }
  if (char === '\r') { grid.x = 0; grid.wrap = false; }
  else if (char === '\n') nextLine(grid);
  else if (char === '\b') { grid.x = Math.max(0, grid.x - 1); grid.wrap = false; }
  else if (char === '\t') { grid.x = Math.min(grid.cols - 1, grid.x + 8 - grid.x % 8); grid.wrap = false; }
  else if (code >= 0x20 && !(code >= 0x7f && code <= 0x9f)) {
    if (grid.wrap) { grid.x = 0; nextLine(grid); }
    grid.cells[grid.y][grid.x] = { text: char, fg: grid.fg, bg: grid.bg };
    if (grid.x === grid.cols - 1) grid.wrap = true;
    else grid.x++;
  }
}

export function parseTerminal(previous, text) {
  const grid = { ...previous, cells: previous.cells.map((row) => row.slice()),
    main: previous.main && { ...previous.main, cells: previous.main.cells.map((row) => row.slice()) } };
  for (const char of text) consume(grid, char);
  return grid;
}
