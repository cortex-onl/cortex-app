// Model 2 QR, byte mode and error correction M. Tables are indexed by version minus one.
//
// The symbol-capacity count, the alignment-pattern spacing and the finder-pattern penalty follow Project Nayuki's
// QR Code generator library, whose notice follows.
//
// QR Code generator library
// Copyright (c) Project Nayuki. (MIT License)
// https://www.nayuki.io/page/qr-code-generator-library
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of
// this software and associated documentation files (the "Software"), to deal in
// the Software without restriction, including without limitation the rights to
// use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
// the Software, and to permit persons to whom the Software is furnished to do so,
// subject to the following conditions:
// - The above copyright notice and this permission notice shall be included in
//   all copies or substantial portions of the Software.
// - The Software is provided "as is", without warranty of any kind, express or
//   implied, including but not limited to the warranties of merchantability,
//   fitness for a particular purpose and noninfringement. In no event shall the
//   authors or copyright holders be liable for any claim, damages or other
//   liability, whether in an action of contract, tort or otherwise, arising from,
//   out of or in connection with the Software or the use or other dealings in the
//   Software.
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];
const ECC = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];

function codewords(version) {
  // Start with the symbol area minus finders, separators, timing and format.
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2;
    bits -= (25 * count - 10) * count - 55; // Alignment patterns.
    if (version >= 7) bits -= 36; // Two copies of the version.
  }
  return Math.floor(bits / 8);
}

function multiply(a, b) {
  let result = 0;
  while (b) {
    if (b & 1) result ^= a;
    a = (a << 1) ^ ((a & 128) ? 0x11d : 0);
    b >>>= 1;
  }
  return result;
}

export function reedSolomon(data, count) {
  // Generator roots are successive powers of 2 in GF(256) with polynomial 0x11d.
  let generator = [1];
  for (let root = 1; generator.length <= count; root = multiply(root, 2)) {
    const next = [...generator, 0];
    generator.forEach((coefficient, i) => { next[i + 1] ^= multiply(coefficient, root); });
    generator = next;
  }
  const remainder = new Array(count).fill(0);
  for (const byte of data) {
    const lead = byte ^ remainder.shift();
    remainder.push(0);
    for (let i = 0; i < count; i++) remainder[i] ^= multiply(generator[i + 1], lead);
  }
  return remainder;
}

function interleave(bytes, version, total, blocks, ecc) {
  const capacity = total - blocks * ecc;
  const data = new Uint8Array(capacity);
  let length = 0;
  const append = (value, width) => {
    for (let bit = width - 1; bit >= 0; bit--, length++) data[length >>> 3] |= ((value >>> bit) & 1) << (7 - length % 8);
  };
  append(4, 4); // Byte mode indicator.
  append(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) append(byte, 8);
  append(0, Math.min(4, capacity * 8 - length));
  for (let i = Math.ceil(length / 8), pad = 0xec; i < capacity; i++, pad ^= 0xec ^ 0x11) data[i] = pad;

  const dataBlocks = [], eccBlocks = [];
  const short = Math.floor(capacity / blocks);
  const shortCount = blocks - capacity % blocks;
  for (let i = 0, start = 0; i < blocks; i++) {
    const end = start + short + Number(i >= shortCount);
    const block = data.subarray(start, end);
    dataBlocks.push(block);
    eccBlocks.push(reedSolomon(block, ecc));
    start = end;
  }
  const words = [];
  for (const group of [dataBlocks, eccBlocks]) {
    for (let i = 0; i < group.at(-1).length; i++) {
      for (const block of group) if (i < block.length) words.push(block[i]);
    }
  }
  return words;
}

function bch(value, width, polynomial) {
  let remainder = value << width;
  const top = 31 - Math.clz32(polynomial);
  for (let bit = 31 - Math.clz32(remainder); bit >= top; bit--) {
    if ((remainder >>> bit) & 1) remainder ^= polynomial << (bit - top);
  }
  return (value << width) | remainder;
}

function drawFormat(size, mask, set) {
  const bits = bch(mask, 10, 0x537) ^ 0x5412; // The two level M bits are zero.
  const put = (i, x, y) => set(x, y, (bits >>> i) & 1);
  for (let i = 0; i < 6; i++) put(i, 8, i);
  put(6, 8, 7); put(7, 8, 8); put(8, 7, 8);
  for (let i = 9; i < 15; i++) put(i, 14 - i, 8);
  for (let i = 0; i < 8; i++) put(i, size - 1 - i, 8);
  for (let i = 8; i < 15; i++) put(i, 8, size - 15 + i);
  set(8, size - 8, 1);
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
];

function penalty(matrix) {
  const size = matrix.length;
  let score = 0, dark = 0;
  for (const [y, row] of matrix.entries()) {
    for (const [x, bit] of row.entries()) {
      dark += bit;
      if (x && y && bit === row[x - 1] && bit === matrix[y - 1][x] && bit === matrix[y - 1][x - 1]) score += 3;
    }
  }
  for (const lines of [matrix, matrix[0].map((_, x) => matrix.map((row) => row[x]))]) {
    for (const line of lines) {
      const runs = [size]; // Light border on each end of the line.
      let color = 0;
      for (const bit of line) {
        if (bit !== color) { runs.push(0); color = bit; }
        runs[runs.length - 1]++;
      }
      let run = 0;
      for (const [i, bit] of line.entries()) {
        run = bit === line[i - 1] ? run + 1 : 1;
        if (run >= 5) score += run === 5 ? 3 : 1;
      }
      if (color) runs.push(0);
      runs[runs.length - 1] += size;
      for (let i = 1; i + 5 < runs.length; i += 2) {
        const [a, b, c, d, e] = runs.slice(i, i + 5);
        if (a !== b || c !== a * 3 || a !== d || a !== e) continue;
        if (runs[i - 1] >= a * 4 && runs[i + 5] >= a) score += 40;
        if (runs[i + 5] >= a * 4 && runs[i - 1] >= a) score += 40;
      }
    }
  }
  return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
}

export function qrMatrix(text, mask) {
  const bytes = Buffer.from(text, 'utf8');
  const index = BLOCKS.findIndex((blocks, i) =>
    bytes.length * 8 + (i < 9 ? 12 : 20) <= (codewords(i + 1) - blocks * ECC[i]) * 8);
  if (index < 0) throw new RangeError('Link is too long for a QR code.');
  const version = index + 1;
  const size = 4 * version + 17;
  const matrix = Array.from({ length: size }, () => Array(size).fill(null));
  const set = (x, y, bit) => { matrix[y][x] = bit; };
  const box = (cx, cy, radius, light) => {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x >= 0 && y >= 0 && x < size && y < size) set(x, y, Number(!light.includes(Math.max(Math.abs(dx), Math.abs(dy)))));
      }
    }
  };
  for (let i = 0; i < size; i++) { set(6, i, 1 - i % 2); set(i, 6, 1 - i % 2); }
  box(3, 3, 4, [2, 4]); box(size - 4, 3, 4, [2, 4]); box(3, size - 4, 4, [2, 4]);
  if (version >= 2) {
    const count = Math.floor(version / 7) + 2;
    const step = version === 32 ? 26 : 2 * Math.floor((4 * version + 2 * count + 1) / (2 * count - 2));
    const positions = Array.from({ length: count }, (_, i) => i === 0 ? 6 : size - 7 - (count - 1 - i) * step);
    for (const x of positions) {
      for (const y of positions) {
        if ((x === 6 && (y === 6 || y === size - 7)) || (y === 6 && x === size - 7)) continue;
        box(x, y, 2, [1]);
      }
    }
  }
  drawFormat(size, 0, set); // Reserve both copies before laying out the data.
  if (version >= 7) {
    const bits = bch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + i % 3, y = Math.floor(i / 3), bit = (bits >>> i) & 1;
      set(x, y, bit); set(y, x, bit);
    }
  }

  const words = interleave(bytes, version, codewords(version), BLOCKS[index], ECC[index]);
  const data = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) {
      const y = ((right + 1) & 2) ? i : size - 1 - i;
      for (let x = right; x >= right - 1; x--) {
        if (matrix[y][x] !== null) continue;
        const bit = data.length;
        data.push([x, y, ((words[bit >>> 3] ?? 0) >>> (7 - bit % 8)) & 1]);
      }
    }
  }

  let best, bestScore = Infinity;
  for (const id of mask === undefined ? MASKS.keys() : [mask]) {
    const candidate = matrix.map((row) => row.slice());
    drawFormat(size, id, (x, y, bit) => { candidate[y][x] = bit; });
    for (const [x, y, bit] of data) candidate[y][x] = bit ^ Number(MASKS[id](x, y));
    const score = penalty(candidate);
    if (score < bestScore) { best = candidate; bestScore = score; }
  }
  return best;
}

export function qrSvg(matrix) {
  const size = matrix.length + 8;
  const marks = matrix.flatMap((row, y) => row.map((bit, x) => bit ? `M${x + 4} ${y + 4}h1v1h-1z` : '')).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#000" d="${marks}"/></svg>`;
}

export function qrTerminal(matrix) {
  const lines = [];
  for (let y = -4; y < matrix.length + 4; y += 2) {
    let line = '';
    for (let x = -4; x < matrix.length + 4; x++) {
      line += ' ▀▄█'[(matrix[y]?.[x] || 0) + 2 * (matrix[y + 1]?.[x] || 0)];
    }
    lines.push(line);
  }
  return lines.join('\n');
}
