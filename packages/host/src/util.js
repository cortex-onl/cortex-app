// Small shared helpers. No dependencies outside the Node standard library.
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';

export const VERSION = '0.0.1';
export function sseEvent(ev) {
  const id = ev.ephemeral || ev.outcome_seq ? '' : `id: ${ev.seq}\n`;
  return `${id}event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}

export const now = () => new Date().toISOString();
export const newId = (prefix) => `${prefix}_${randomBytes(6).toString('hex')}`;

/** An error every surface can render. `fix` tells a person or an agent what to change. */
export class ApiError extends Error {
  constructor(status, code, message, fix, field) {
    super(message);
    this.status = status; this.code = code; this.fix = fix; this.field = field;
  }
  toJSON() {
    const error = { code: this.code, message: this.message };
    if (this.fix) error.fix = this.fix;
    if (this.field !== undefined) error.field = this.field;
    return { error };
  }
}

/** Call onLine for every non-empty line a stream produces. */
export function onLines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
  stream.on('end', () => { if (buf.trim()) onLine(buf); buf = ''; });
}

/** Find an executable on PATH or in the usual per-user install directories. */
export function which(bin, extraDirs = []) {
  if (bin.includes('/')) return existsSync(bin) ? bin : null;
  const home = homedir();
  const dirs = [
    ...(process.env.PATH || '').split(delimiter),
    ...extraDirs,
    join(home, '.local/bin'), join(home, 'bin'), join(home, '.grok/bin'),
    '/opt/homebrew/bin', '/usr/local/bin',
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const p = join(dir, bin);
    try { if (statSync(p).isFile()) return p; } catch { /* keep looking */ }
  }
  return null;
}

export const APPROVAL_INPUT_LIMIT = 8000;

/** Keep stored tool output bounded so a session log stays small. */
export function clip(value, max = 32_000) {
  if (value == null) return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text.length <= max) return typeof value === 'string' ? value : value;
  return text.slice(0, max) + `\n[clipped ${text.length - max} more characters]`;
}

/**
 * Check an input object against a small schema: { field: { type, required, enum, description } }.
 * A failure names the field and says how to fix it, so a caller can correct the call in one try.
 */
export function validate(schema, input, opName) {
  const out = {};
  for (const [field, rule] of Object.entries(schema || {})) {
    let v = input?.[field];
    // Some optional fields distinguish absence from an explicitly supplied value.
    if (rule.preserveSupplied && Object.hasOwn(input ?? {}, field)) {
      out[field] = v;
      continue;
    }
    if (v === undefined || v === null || (v === '' && !rule.allowEmpty)) {
      if (rule.required) {
        throw new ApiError(400, 'missing_field', `${opName} needs "${field}".`,
          `Send "${field}" (${rule.type}): ${rule.description}`, field);
      }
      if (rule.default !== undefined) out[field] = rule.default;
      continue;
    }
    if (rule.type === 'integer' || rule.type === 'number') {
      const n = Number(v);
      if (rule.strict && (!Number.isSafeInteger(n) || (typeof v !== 'number' && (typeof v !== 'string' || !/^-?\d+$/.test(v))))) {
        throw new ApiError(400, 'bad_field', `"${field}" must be an integer.`,
          rule.fix || `Send "${field}" as an integer from the checkpoint list.`, field);
      }
      if (!Number.isFinite(n)) {
        throw new ApiError(400, 'bad_field', `"${field}" must be a number, got ${JSON.stringify(v)}.`,
          `Send "${field}" as a number.`, field);
      }
      v = rule.type === 'integer' ? Math.trunc(n) : n;
      if (v < (rule.minimum ?? -Infinity) || v > (rule.maximum ?? Infinity)) {
        throw new ApiError(400, 'bad_field', `"${field}" is outside the allowed range.`,
          `Send "${field}" between ${rule.minimum} and ${rule.maximum}.`, field);
      }
    } else if (rule.type === 'boolean') {
      if (rule.strict && ![true, false, 'true', 'false', '1', '0'].includes(v)) {
        throw new ApiError(400, 'bad_field', `"${field}" must be true or false.`, `Send "${field}" as a boolean.`, field);
      }
      v = v === true || v === 'true' || v === '1';
    } else if (rule.type === 'array') {
      if (!rule.strict && typeof v === 'string') v = v.split(',').map((s) => s.trim()).filter(Boolean);
      if (!Array.isArray(v)) {
        const fix = rule.strict ? `Send "${field}" as a JSON array.` : `Send "${field}" as a JSON array, or as a comma-separated string.`;
        throw new ApiError(400, 'bad_field', `"${field}" must be a list.`, fix, field);
      }
    } else if (rule.type === 'object' && (typeof v !== 'object' || Array.isArray(v))) {
      throw new ApiError(400, 'bad_field', `"${field}" must be an object.`, `Send "${field}" as a JSON object.`, field);
    } else if (rule.type === 'string' && typeof v !== 'string') {
      if (rule.strict) throw new ApiError(400, 'bad_field', `"${field}" must be text.`, rule.fix || `Send "${field}" as a string.`, field);
      v = String(v);
    }
    if (rule.items?.enum && !v.every((item) => rule.items.enum.includes(item))) {
      throw new ApiError(400, 'bad_field', `"${field}" contains an unsupported value.`,
        `Use values from: ${rule.items.enum.join(', ')}.`, field);
    }
    if (rule.enum && !rule.enum.includes(v)) {
      throw new ApiError(400, 'bad_field', `"${field}" was ${JSON.stringify(v)}.`,
        `Use one of: ${rule.enum.join(', ')}.`, field);
    }
    out[field] = v;
  }
  return out;
}
