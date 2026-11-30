import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, read, realpathSync, renameSync, statSync, unlinkSync, writeFile } from 'node:fs';
import { basename, isAbsolute, join, parse, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { ApiError, newId } from './util.js';

const readAt = promisify(read);
const write = promisify(writeFile);
const LIMIT = 32 * 1024 * 1024;
const LINE_LIMIT = 4 * 1024 * 1024;
const noFollow = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const uid = () => process.getuid();

const invalidPath = () => new Error('The memory path changed or is not private.');
const tooLarge = () => new ApiError(413, 'memory_transcript_too_large',
  'The event log or memory transcript exceeds the export limit.',
  'Use a smaller session. Logs and transcripts can be up to 32 MiB, with event lines up to 4 MiB.');

function checkedDirectory(path, { ancestor = false } = {}) {
  const st = lstatSync(path, { bigint: true });
  // A sticky ancestor such as /tmp is usable because every next component must be
  // owned by root or this account. The actual host, session and output dirs must
  // exclude writes by other accounts and groups.
  if (!st.isDirectory() || (st.uid !== 0n && st.uid !== BigInt(uid())) ||
      ((st.mode & 0o022n) && !(ancestor && (st.mode & 0o1000n)))) throw invalidPath();
  return st;
}

class Directory {
  constructor(path) {
    this.path = path;
    const root = parse(path).root;
    const components = [root];
    for (const name of relative(root, path).split(sep).filter(Boolean)) {
      components.push(join(components.at(-1), name));
    }
    this.chain = components.map((path, i) => [path, checkedDirectory(path, { ancestor: i < components.length - 1 })]);
    this.fd = openSync(path, noFollow | constants.O_DIRECTORY);
    try {
      this.assertCurrent();
      // Linux can also bind relative filesystem operations to the open directory.
      this.anchor = process.platform === 'linux' ? `/proc/self/fd/${this.fd}` : path;
      if (!same(statSync(this.anchor, { bigint: true }), fstatSync(this.fd, { bigint: true }))) throw invalidPath();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  assertCurrent() {
    let current;
    for (const [path, saved] of this.chain) {
      current = checkedDirectory(path, { ancestor: path !== this.path });
      if (!same(current, saved)) throw invalidPath();
    }
    if (!same(current, fstatSync(this.fd, { bigint: true }))) throw invalidPath();
  }

  at(name) { return join(this.anchor, name); }
  close() { closeSync(this.fd); }
}

export function memoryDirectory(store, id, home) {
  home = realpathSync(home);
  const hostHome = realpathSync(store.dir);
  const fromHome = relative(home, hostHome);
  if (fromHome === '..' || fromHome.startsWith(`..${sep}`) || isAbsolute(fromHome) ||
      !id || id === '.' || id === '..' || basename(id) !== id) throw invalidPath();
  const host = new Directory(hostHome);
  try {
    host.assertCurrent();
    try { mkdirSync(host.at('memory-out'), { mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    host.assertCurrent();
    const dir = new Directory(join(hostHome, 'memory-out'));
    try {
      if (fstatSync(dir.fd).uid !== uid()) throw invalidPath();
      fchmodSync(dir.fd, 0o700);
      return { dir, hostHome, home };
    } catch (err) {
      dir.close();
      throw err;
    }
  } finally {
    host.close();
  }
}

function snapshot(hostHome, id) {
  const dir = new Directory(join(hostHome, 'sessions', id));
  try {
    let fd;
    try { fd = openSync(dir.at('events.jsonl'), noFollow); }
    catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== uid() || st.nlink !== 1 || (st.mode & 0o022)) throw invalidPath();
      dir.assertCurrent();
      if (!same(fstatSync(fd, { bigint: true }), lstatSync(join(dir.path, 'events.jsonl'), { bigint: true }))) throw invalidPath();
      if (st.size > LIMIT) throw tooLarge();
      return { fd, size: st.size };
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  } finally {
    dir.close();
  }
}

function parseEvent(parts, length) {
  try {
    const event = JSON.parse(Buffer.concat(parts, length).toString('utf8'));
    if (event?.seq > 0) return event;
  } catch { /* Skip broken rows as the session log reader does. */ }
}

async function* events(source) {
  if (!source) return;
  let parts = [], length = 0;
  for (let offset = 0; offset < source.size;) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, source.size - offset));
    const { bytesRead } = await readAt(source.fd, chunk, 0, chunk.length, offset);
    if (!bytesRead) throw invalidPath();
    offset += bytesRead;
    for (let start = 0; start < bytesRead;) {
      const newline = chunk.subarray(0, bytesRead).indexOf(10, start);
      const end = newline < 0 ? bytesRead : newline;
      length += end - start;
      if (length > LINE_LIMIT) throw tooLarge();
      parts.push(chunk.subarray(start, end));
      start = end + 1;
      if (newline < 0) break;
      const event = parseEvent(parts, length);
      if (event) yield event;
      parts = [];
      length = 0;
    }
  }
  if (length) {
    const event = parseEvent(parts, length);
    if (event) yield event;
  }
}

async function* transcript(source) {
  const calls = new Map();
  const row = (role, content) => JSON.stringify({ type: role, message: { role, content } }) + '\n';
  for await (const { seq, type, data } of events(source)) {
    switch (type) {
      case 'turn.started':
        calls.clear();
        yield row('user', data.text);
        break;
      case 'message.completed':
        yield row('assistant', data.text);
        break;
      case 'tool.started': {
        // Adapter IDs can be reused on retries or in a later turn.
        const id = `toolu_${seq}`;
        calls.set(data.id, id);
        yield row('assistant', [{ type: 'tool_use', id, name: data.name, input: data.input ?? {} }]);
        break;
      }
      case 'tool.completed': {
        const id = calls.get(data.id);
        if (!id) break;
        calls.delete(data.id);
        const output = data.output ?? '';
        const content = typeof output === 'string' ? output : JSON.stringify(output);
        yield row('user', [{ type: 'tool_result', tool_use_id: id, content, is_error: data.status === 'failed' }]);
        break;
      }
    }
  }
}

export async function stageTranscript(dir, hostHome, id, signal) {
  // Pin the log and its length before the first await. Later turns may append
  // while this request is streaming, but those bytes belong to another snapshot.
  const source = snapshot(hostHome, id);
  const name = newId('.transcript');
  let fd, staged, published = false;
  function checkFile(path) {
    dir.assertCurrent();
    const st = lstatSync(path, { bigint: true });
    if (!st.isFile() || !same(staged, st) || st.nlink !== 1n || (st.mode & 0o777n) !== 0o600n) throw invalidPath();
  }
  function remove(file) {
    if (!staged) return;
    const path = dir.at(file);
    try {
      if (process.platform !== 'linux') dir.assertCurrent();
      if (same(staged, lstatSync(path, { bigint: true }))) unlinkSync(path);
    } catch { /* A missing or replaced staging file belongs to someone else. */ }
  }
  try {
    dir.assertCurrent();
    fd = openSync(dir.at(name), 'wx', 0o600);
    staged = fstatSync(fd, { bigint: true });
    fchmodSync(fd, 0o600);
    checkFile(join(dir.path, name));
    let bytes = 0;
    for await (const row of transcript(source)) {
      signal.throwIfAborted();
      bytes += Buffer.byteLength(row);
      if (bytes > LIMIT) throw tooLarge();
      await write(fd, row);
    }
    return {
      publish() {
        checkFile(join(dir.path, name));
        const file = id + '.jsonl';
        const path = join(dir.path, file);
        renameSync(dir.at(name), dir.at(file));
        try { checkFile(path); }
        catch (err) { remove(file); throw err; }
        published = true;
        return path;
      },
      remove() { if (!published) remove(name); },
    };
  } catch (err) {
    remove(name);
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (source) closeSync(source.fd);
  }
}
