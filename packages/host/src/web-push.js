// The RFC 8291 encrypted record and RFC 8292 VAPID credentials.
import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from 'node:crypto';

export function generateVapidKey() {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'jwk' });
}

export function loadVapidKey(jwk) {
  const privateKey = createPrivateKey({ key: jwk, format: 'jwk' });
  const publicKey = point(jwk.x, jwk.y).toString('base64url');
  if (privateKey.asymmetricKeyDetails.namedCurve !== 'prime256v1' || publicKey.length !== 87) {
    throw new Error('Invalid VAPID key');
  }
  return { privateKey, publicKey };
}

function point(x, y) {
  return Buffer.concat([Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
}

export function vapidAuthorization({ privateKey, publicKey }, origin, subject) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const claims = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud: origin, exp, sub: subject })}`;
  const signature = sign('sha256', Buffer.from(claims), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${claims}.${signature.toString('base64url')}, k=${publicKey}`;
}

export function encryptPush({ p256dh, auth }, payload) {
  const receiver = Buffer.from(p256dh, 'base64url');
  const sender = createECDH('prime256v1');
  const senderPublic = sender.generateKeys();
  const shared = sender.computeSecret(receiver);
  const salt = randomBytes(16);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver, senderPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, Buffer.from(auth, 'base64url'), info, 32));
  const key = hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12);
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  // RFC 8188: the per-message header contains salt, record size and sender public key.
  const header = Buffer.alloc(21);
  salt.copy(header);
  header.writeUInt32BE(4096, 16);
  header[20] = senderPublic.length;
  const record = Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.of(2)]);
  return Buffer.concat([header, senderPublic, cipher.update(record), cipher.final(), cipher.getAuthTag()]);
}
