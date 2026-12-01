import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  #home;
  #owner;
  #list;
  #pending = [];
  #failures = [];
  #onRevoke;

  constructor(home, owner, onRevoke) {
    this.#home = home;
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

  #save(list, file = this.#file) {
    const tmp = `${file}.${newId('tmp')}`;
    try {
      writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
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
      if (timingSafeEqual(given, Buffer.from(device.token_sha256, 'hex'))) {
        try {
          const revocation = this.#revocationState(device);
          if (!revocation.at && !revocation.unavailable) found = device;
        }
        catch { /* Device authorization fails closed if revocation cannot be checked. */ }
      }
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

  #revocationFile(id) {
    if (!/^dev_[a-f0-9]{12}$/.test(id)) throw new Error('Invalid device id');
    return join(this.#home, `devices.revoked.${id}.json`);
  }

  #revocationState(device) {
    if (device.revoked_at) return { at: device.revoked_at };
    const file = this.#revocationFile(device.id);
    let stat;
    try { stat = lstatSync(file); }
    catch (err) {
      if (err.code === 'ENOENT') return { at: null };
      return { unavailable: true };
    }
    // A FIFO or directory must not be opened. A blocking read would stall devices.list.
    if (!stat.isFile()) return { unavailable: true };
    try {
      const stamp = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof stamp === 'string' && Number.isFinite(Date.parse(stamp))) return { at: stamp };
    } catch (err) {
      if (err.code === 'ENOENT') return { at: null };
    }
    return { unavailable: true };
  }

  active(id) {
    // A durable revocation wins over a peer's stale write of an older device snapshot.
    try {
      const list = JSON.parse(readFileSync(this.#file, 'utf8'));
      const device = list.find((entry) => entry.id === id);
      if (!device) return false;
      const revocation = this.#revocationState(device);
      return !revocation.at && !revocation.unavailable;
    } catch { return false; }
  }

  list() {
    return {
      devices: this.#list.map((device) => {
        const revocation = this.#revocationState(device);
        const row = publicDevice({ ...device, revoked_at: revocation.at ?? null });
        if (revocation.unavailable) row.revocation_unavailable = true;
        return row;
      }),
    };
  }

  revoke(id) {
    const device = this.#list.find((entry) => entry.id === id);
    if (!device) throw new ApiError(404, 'device_not_found', 'That device does not exist.', 'Call devices.list and use its id.', 'id');
    if (!device.revoked_at) {
      const revocation = this.#revocationState(device);
      const revokedAt = revocation.unavailable ? now() : (revocation.at || now());
      const record = this.#revocationFile(id);
      // Only a revocation file this call creates may be removed if the device list cannot be saved.
      // A file already on disk is a durable revocation and must keep the token refused.
      let created = false;
      try { created = !existsSync(record); }
      catch { created = false; }
      this.#save(revokedAt, record);
      try { this.#update(device, { revoked_at: revokedAt }); }
      catch (error) {
        if (created) {
          try { rmSync(record, { force: true }); } catch { /* The list update is the failure the caller sees. */ }
        }
        throw error;
      }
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
