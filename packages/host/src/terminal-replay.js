// Compute control state at the raw byte ring boundary, without retaining a grid.
function consumeControl(state, char) {
  const code = char.codePointAt(0);
  const cancel = code === 0x18 || code === 0x1a;
  if (state.mode === 'osc' || state.mode === 'string' || state.mode.endsWith('-escape')) {
    if (cancel || code === 0x9c || (state.mode.startsWith('osc') && code === 7)
      || (state.mode.endsWith('-escape') && char === '\\')) state.mode = 'text';
    else if (code === 0x1b) state.mode = state.mode.startsWith('osc') ? 'osc-escape' : 'string-escape';
    else if (state.mode.endsWith('-escape')) state.mode = state.mode.split('-')[0];
    return;
  }
  if (code === 0x1b) { state.mode = 'escape'; return; }
  if (code === 0x9b || (state.mode === 'escape' && char === '[')) { state.mode = 'csi'; state.sequence = ''; return; }
  if (code === 0x9d || (state.mode === 'escape' && char === ']')) { state.mode = 'osc'; return; }
  if ([0x90, 0x98, 0x9e, 0x9f].includes(code) || (state.mode === 'escape' && 'PX^_'.includes(char))) { state.mode = 'string'; return; }
  if (state.mode === 'escape' || state.mode === 'intermediate') {
    state.mode = code >= 0x20 && code <= 0x2f ? 'intermediate' : 'text';
    return;
  }
  if (state.mode === 'csi' || state.mode === 'csi-discard') {
    if (code >= 0x40 && code <= 0x7e || cancel) {
      if (state.mode === 'csi' && !cancel) noteModes(state, char);
      state.mode = 'text';
    } else if (state.sequence.length >= 128) state.mode = 'csi-discard';
    else if (state.mode === 'csi') state.sequence += char;
  }
}

function noteModes(state, command) {
  if ((command !== 'h' && command !== 'l') || !state.sequence.startsWith('?')) return;
  const flags = state.sequence.slice(1).split(';');
  if (flags.some((flag) => !flag || /[^0-9]/.test(flag))) return;
  if (flags.includes('1')) state.applicationCursor = command === 'h';
  if (flags.some((flag) => ['47', '1047', '1049'].includes(flag))) state.alternate = command === 'h';
}

// A replay can start in the middle of a character. Preserve only an unfinished
// UTF-8 prefix, using the same valid lead/continuation ranges as TextDecoder.
function utf8Tail(bytes) {
  const length = bytes.length;
  let at = length - 1;
  while (at >= 0 && length - at <= 3 && (bytes[at] & 0xc0) === 0x80) at--;
  if (at < 0 || length - at > 3) return length;
  const lead = bytes[at];
  const need = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
  if (length - at >= need) return length;
  const second = bytes[at + 1];
  if (second !== undefined && ((lead === 0xe0 && second < 0xa0) || (lead === 0xed && second > 0x9f)
    || (lead === 0xf0 && second < 0x90) || (lead === 0xf4 && second > 0x8f))) return length;
  return at;
}

export class TerminalReplay {
  #decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  #pending = Buffer.alloc(0);
  #state = { mode: 'text', sequence: '', applicationCursor: false, alternate: false };

  consume(bytes) {
    if (!bytes.length) return;
    if (this.#pending.length) bytes = Buffer.concat([this.#pending, bytes]);
    const cut = utf8Tail(bytes);
    for (const char of this.#decoder.decode(bytes.subarray(0, cut))) consumeControl(this.#state, char);
    // The ring will overwrite its storage after we return.
    this.#pending = Buffer.from(bytes.subarray(cut));
  }

  state() {
    return { ...this.#state, ...(this.#pending.length ? { utf8Prefix: this.#pending.toString('base64') } : {}) };
  }
}
