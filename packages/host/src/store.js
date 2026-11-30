// Sessions live as plain files: one folder per session, with session.json and an append-only
// events.jsonl. A person or an agent can read them with cat. Nothing is held in memory but the
// session summaries, so the host stays the same size however long the history gets.
import {
  appendFileSync, closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { newId } from './util.js';

function repairAppendBoundary(file) {
  let fd;
  try { fd = openSync(file, 'r+'); }
  catch (err) { if (err.code === 'ENOENT') return; throw err; }
  try {
    let end = fstatSync(fd).size;
    if (!end) return;
    const chunk = Buffer.alloc(4096);
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const length = end - start;
      readSync(fd, chunk, 0, length, start);
      if (end === fstatSync(fd).size && chunk[length - 1] === 0x0a) return;
      const newline = chunk.subarray(0, length).lastIndexOf(0x0a);
      if (newline >= 0) { ftruncateSync(fd, start + newline + 1); return; }
      end = start;
    }
    ftruncateSync(fd, 0);
  } finally { closeSync(fd); }
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(join(dir, 'sessions'), { recursive: true, mode: 0o700 });
  }
  sessionDir(id) { return join(this.dir, 'sessions', id); }

  saveSession(session) {
    const dir = this.sessionDir(session.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, 'session.json.tmp');
    writeFileSync(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    renameSync(tmp, join(dir, 'session.json'));
  }

  loadSessions() {
    const root = join(this.dir, 'sessions');
    const out = [];
    for (const id of readdirSync(root)) {
      try { out.push(JSON.parse(readFileSync(join(root, id, 'session.json'), 'utf8'))); } catch { /* skip a broken folder */ }
    }
    return out;
  }

  append(sessionId, event) {
    const file = join(this.sessionDir(sessionId), 'events.jsonl');
    repairAppendBoundary(file);
    appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
  }

  saveRaces(races) {
    this.writeJson('..', 'races.json', races, { atomic: true });
  }

  appendRace(id, event) {
    const dir = join(this.dir, 'races', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
  }

  /** Events with seq greater than `after`, oldest first. */
  readEvents(sessionId, after = 0, limit = 1000) {
    const file = join(this.sessionDir(sessionId), 'events.jsonl');
    if (!existsSync(file)) return [];
    const out = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      if (Number.isSafeInteger(ev?.seq) && ev.seq > after) { out.push(ev); if (out.length >= limit) break; }
    }
    return out;
  }

  readJson(sessionId, name, fallback) {
    try { return JSON.parse(readFileSync(join(this.sessionDir(sessionId), name), 'utf8')); } catch { return fallback; }
  }
  writeJson(sessionId, name, value, { atomic = false } = {}) {
    const path = join(this.sessionDir(sessionId), name);
    const json = JSON.stringify(value);
    if (!atomic) return writeFileSync(path, json, { mode: 0o600 });
    const tmp = path + '.' + newId('tmp');
    try {
      writeFileSync(tmp, json, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, path);
    } finally { rmSync(tmp, { force: true }); }
  }
}
