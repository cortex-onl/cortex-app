import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { qrMatrix, qrSvg } from './qr.js';
import { ApiError, newId, now } from './util.js';

export const DEVICE_SCOPES = ['read', 'approve', 'control', 'admin', 'git', 'terminal'];
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MINUTE = 60_000;
const hash = (text) => createHash('sha256').update(text).digest();
const publicDevice = ({ token_sha256, ...device }) => device;

export class Devices {
  #file;
  #owner;
  #list;
  #pending = [];
  #failures = [];
  #onRevoke;

  constructor(home, owner, onRevoke) {
    this.#file = join(home, 'devices.json');
    this.#owner = hash(owner);
    this.#onRevoke = onRevoke;
    if (existsSync(this.#file)) {
      chmodSync(this.#file, 0o600);
      this.#list = JSON.parse(readFileSync(this.#file, 'utf8'));
    } else {
      this.#list = [];
      this.#save(this.#list);
    }
  }

  #save(list) {
    const tmp = `${this.#file}.${newId('tmp')}`;
    try {
      writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.#file);
    } catch (err) {
      if (err.code !== 'EEXIST') {
        try { rmSync(tmp, { force: true }); } catch { /* Keep the original write error. */ }
      }
      throw new ApiError(503, 'device_storage_unavailable', 'The host could not save paired devices.',
        'Check the host folder permissions and available disk space, then retry.');
    }
  }

  #update(device, changes) {
    this.#save(this.#list.map((entry) => entry === device ? { ...device, ...changes } : entry));
    Object.assign(device, changes);
  }

  authenticate(token) {
    if (!token?.trim()) return null;
    const given = hash(token);
    const owner = timingSafeEqual(given, this.#owner);
    let found = null;
    for (const device of this.#list) {
      if (timingSafeEqual(given, Buffer.from(device.token_sha256, 'hex')) && !device.revoked_at) found = device;
    }
    return owner ? { scopes: DEVICE_SCOPES } : found;
  }

  seen(device) {
    if (device?.id && Date.now() - Date.parse(device.last_seen_at) >= 1000) {
      try { this.#update(device, { last_seen_at: now() }); }
      catch { /* Activity is optional. Keep the previously persisted value on failure. */ }
    }
  }

  #unexpired(at) {
    this.#pending = this.#pending.filter((entry) => entry.expires > at);
  }

  #find(digest) {
    let found = null;
    for (const entry of this.#pending) if (timingSafeEqual(digest, entry.digest)) found = entry;
    return found;
  }

  pair({ name, scopes, ttl_s }, { base, identity }) {
    for (const scope of scopes) requireScope(identity, scope);
    const at = Date.now();
    this.#unexpired(at);
    let code, digest;
    do {
      const chars = Array.from(randomBytes(8), (byte) => ALPHABET[byte & 31]).join('');
      code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
      digest = hash(chars);
    } while (this.#find(digest));

    const query = new URLSearchParams({ url: base, code });
    const phone_url = `cortex://pair?${query}`;
    const browser_url = `${base}/#pair=${code}`;
    const qr_svg = qrSvg(qrMatrix(phone_url));
    const expires = at + ttl_s * 1000;
    this.#pending.push({ digest, name, scopes: [...new Set(scopes)], expires, issuer: identity.id });
    return { code, expires_at: new Date(expires).toISOString(), phone_url, browser_url, qr_svg };
  }

  checkClaimRate() {
    const cutoff = performance.now() - MINUTE;
    this.#failures = this.#failures.filter((at) => at > cutoff);
    if (this.#failures.length >= 5) {
      throw new ApiError(429, 'too_many_attempts', 'This host has had five failed pairing attempts in the last minute.',
        'Wait one minute, then try the current pairing code. Ask an admin to create a new code if needed.');
    }
  }

  recordClaimFailure() { this.#failures.push(performance.now()); }

  claim({ code, name }) {
    const at = Date.now();
    this.#unexpired(at);
    const digest = hash(code.trim().toUpperCase().replaceAll('-', '').replaceAll('O', '0').replace(/[IL]/g, '1'));
    const pending = this.#find(digest);
    if (!pending) {
      this.recordClaimFailure();
      throw new ApiError(400, 'invalid_pairing_code', 'That pairing code is invalid, expired or already used.',
        'Ask an admin to make a new pairing link and use it before it expires.', 'code');
    }

    const token = randomBytes(32).toString('base64url');
    const stamp = new Date(at).toISOString();
    const device = {
      id: newId('dev'), name: name?.trim() || pending.name?.trim() || 'Device', scopes: pending.scopes,
      token_sha256: hash(token).toString('hex'), created_at: stamp, last_seen_at: stamp, revoked_at: null,
    };
    this.#save([...this.#list, device]);
    this.#list.push(device);
    this.#pending.splice(this.#pending.indexOf(pending), 1);
    return { id: device.id, token, scopes: device.scopes };
  }

  active(id) { return this.#list.some((device) => device.id === id && !device.revoked_at); }

  list() { return { devices: this.#list.map(publicDevice) }; }

  revoke(id) {
    const device = this.#list.find((entry) => entry.id === id);
    if (!device) throw new ApiError(404, 'device_not_found', 'That device does not exist.', 'Call devices.list and use its id.', 'id');
    if (!device.revoked_at) {
      this.#update(device, { revoked_at: now() });
      this.#pending = this.#pending.filter((entry) => entry.issuer !== id);
      this.#onRevoke(id);
    }
    return publicDevice(device);
  }
}

export function requireScope(identity, scope, byCode = false) {
  if (!DEVICE_SCOPES.includes(scope)) {
    throw new ApiError(403, 'scope_missing', 'This operation does not declare a valid scope.',
      `Declare a scope from ${DEVICE_SCOPES.join(', ')}.`, null);
  }
  if (!byCode && !identity?.scopes.includes(scope)) {
    throw new ApiError(403, 'scope_missing', `This call requires the "${scope}" scope.`,
      `Ask the host owner to pair this device with the "${scope}" scope, or use the owner token.`, null);
  }
}
