// Use the host's forwarding deadline for the whole operation, including the response headers.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { compose, Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from 'node:zlib';

async function* inflate(source) {
  const { value: first, done } = await source.next();
  if (done) return;
  async function* chunks() {
    yield first;
    yield* source;
  }
  // Some servers send raw deflate blocks instead of a zlib-wrapped stream.
  const decoder = (first[0] & 15) === 8 ? createInflate() : createInflateRaw();
  yield* compose(Readable.from(chunks(), { objectMode: false }), decoder);
}

function responseBody(res) {
  const encodings = res.headers['content-encoding']?.toLowerCase().split(',').map((value) => value.trim());
  const supported = encodings?.every((value) => ['gzip', 'x-gzip', 'deflate', 'br'].includes(value));
  const decoders = supported && ![204, 205, 304].includes(res.statusCode) ? encodings.reverse().map((value) => {
    if (value === 'deflate') return inflate;
    if (value === 'br') return createBrotliDecompress();
    return createGunzip();
  }) : [];
  const stream = decoders.length ? compose(res, ...decoders) : res;
  // Keep the web-stream queue bounded in bytes, including for streamed events.
  return Readable.toWeb(stream, { strategy: { highWaterMark: res.readableHighWaterMark, size: (chunk) => chunk.byteLength } });
}

export function requestPeer(url, { method, body, headers, signal }, onSent) {
  const secure = url.protocol === 'https:';
  const send = secure ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(url, {
      method, signal, headers: {
        ...headers, 'accept-encoding': secure ? 'br, gzip, deflate' : 'gzip, deflate',
        ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }),
      },
    }, (res) => {
      const status = res.statusCode;
      resolve({ status, ok: status >= 200 && status < 300, headers: new Headers(res.headers), body: responseBody(res) });
    });
    request.once('error', reject);
    request.once('finish', onSent);
    // A socket can reset after accepting bytes but before the request emits finish.
    request.once('socket', (socket) => {
      if (request.reusedSocket) onSent();
      else socket.once(secure ? 'secureConnect' : 'connect', onSent);
    });
    request.end(body);
  });
}
