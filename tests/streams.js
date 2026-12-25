// Compressed streams for the tests: real ones, damaged ones, ones written bit
// by bit to use every corner of the format, and what zlib makes of them.
import zlib from 'node:zlib';

/** Repeatable random numbers (xorshift32): r(n) is in 0..n-1. */
export function random(seed) {
  let s = Math.imul(seed, 0x9e3779b1) >>> 0 || 1;
  const r = (n) => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) % n; };
  r.pick = (list) => list[r(list.length)];
  r.bytes = (n) => Buffer.from(Array.from({ length: n }, () => r(256)));
  r.sample = (list, n) => { const a = [...list]; for (let i = 0; i < n && i < a.length; i++) { const j = i + r(a.length - i); [a[i], a[j]] = [a[j], a[i]]; } return a.slice(0, n); };
  return r;
}

// ---- the reference -----------------------------------------------------------

/**
 * A zlib header may name a window smaller than the distances that follow. Then
 * zlib's verdict depends on the size of the buffers it is given: it calls the
 * stream corrupt when the bytes are no longer at hand. With a header that names
 * 32 KiB, and is the same otherwise, it always finds them.
 */
export function widest(data) {
  if (data.length < 2 || (data[0] & 0x8f) !== 8 || data[0] === 0x78 || data.readUInt16BE(0) % 31) return data;
  const wide = Buffer.from(data), rest = data[1] & 0xe0;
  wide[0] = 0x78;
  wide[1] = rest + (31 - (0x7800 + rest) % 31) % 31;
  return wide;
}

/**
 * What Node's zlib says about the one stream at the start of `data`:
 * { kind: 'done', output, consumed }, { kind: 'truncated' } or { kind: 'corrupt' }.
 */
export function reference(data, format) {
  if (format === 'zlib') data = widest(data);
  const inflate = { zlib: zlib.inflateSync, gzip: zlib.gunzipSync, raw: zlib.inflateRawSync }[format];
  try {
    const { buffer, engine } = inflate(data, { info: true, maxOutputLength: 2 ** 29 });
    return { kind: 'done', output: buffer, consumed: engine.bytesWritten };
  } catch (error) {
    if (error.code === 'Z_BUF_ERROR') return { kind: 'truncated' };
    if (error.code === 'Z_DATA_ERROR' || error.code === 'Z_NEED_DICT') return { kind: 'corrupt' };
    throw error;
  }
}

// ---- writing deflate by hand ---------------------------------------------------

export class Bits {
  #bytes = []; #acc = 0; #n = 0;
  /** `n` bits of `value`, lowest first */
  put(value, n) {
    for (let i = 0; i < n; i++) {
      this.#acc |= (Math.floor(value / 2 ** i) & 1) << this.#n;
      if (++this.#n === 8) { this.#bytes.push(this.#acc); this.#acc = this.#n = 0; }
    }
    return this;
  }
  /** a Huffman code [value, length], highest bit first */
  code([value, length]) { for (let i = length - 1; i >= 0; i--) this.put((value >> i) & 1, 1); return this; }
  align() { while (this.#n) this.put(0, 1); return this; }
  raw(bytes) { this.align(); for (const b of bytes) this.#bytes.push(b); return this; }
  get length() { return this.#bytes.length; }
  done() { this.align(); return Buffer.from(this.#bytes); }
}

export const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
export const LENGTHS = [], DISTANCES = []; // symbol - 257, and distance symbol -> [base, extra bits]
for (let i = 0, base = 3; i < 28; i++) { const extra = i < 8 ? 0 : (i - 4) >> 2; LENGTHS.push([base, extra]); base += 1 << extra; }
LENGTHS.push([258, 0]);
for (let i = 0, base = 1; i < 30; i++) { const extra = i < 4 ? 0 : (i - 2) >> 1; DISTANCES.push([base, extra]); base += 1 << extra; }
const FIXED = [[...Array(144).fill(8), ...Array(112).fill(9), ...Array(24).fill(7), ...Array(8).fill(8)], Array(32).fill(5)];

/** Canonical codes [value, length] from code lengths (RFC 1951, 3.2.2). */
export function canonical(lengths) {
  const codes = [];
  for (let length = 1, value = 0; length <= 15; length++, value <<= 1) lengths.forEach((l, symbol) => { if (l === length) codes[symbol] = [value++, length]; });
  return codes;
}

/** A dynamic block header for these code lengths, each written out. Returns the two codes. */
export function dynamicHeader(bits, last, litlens, distlens) {
  bits.put(last, 1).put(2, 2).put(litlens.length - 257, 5).put(distlens.length - 1, 5).put(15, 4);
  for (const symbol of ORDER) bits.put(symbol < 16 ? 4 : 0, 3); // sixteen 4-bit codes, for lengths 0..15
  for (const length of [...litlens, ...distlens]) bits.code([length, 4]);
  return [canonical(litlens), canonical(distlens)];
}

/** Lengths of a random complete code with `n` symbols. */
export function tree(r, n, max) {
  if (n === 1) return [1];
  const leaves = [0];
  while (leaves.length < n) {
    let i = r(3) ? r(leaves.length) : leaves.length - 1; // splitting the last one often gives long codes
    if (leaves[i] >= max) i = leaves.findIndex((l) => l < max);
    leaves.push(++leaves[i]);
  }
  return leaves;
}

/**
 * A raw deflate stream built symbol by symbol: any mix of block types, random
 * codes up to 15 bits, every length and distance symbol, matches up to 32 KiB
 * back. About a third are damaged, in places a compressor's output never is.
 * With `far`, most of it has 32 KiB of output before it and enough input behind it
 * for the wide table. That is where real data spends its time, in $fastw and $fastl.
 */
export function randomDeflate(r, far = false) {
  const bits = new Bits(), blocks = 1 + r(6), target = far ? 70000 : r(8) < 5 ? 300 : r.pick([5000, 70000, 200000]);
  let made = 0;
  if (far) { // 32 KiB and more to begin with, from some 3 KiB of input
    const phrases = Array.from({ length: 30 }, () => r.bytes(20 + r(200))), front = [];
    while (made < 32768 + r(300)) { front.push(r.pick(phrases)); made += front.at(-1).length; }
    bits.raw(zlib.deflateRawSync(Buffer.concat(front), { finishFlush: zlib.constants.Z_SYNC_FLUSH }));
  }
  for (let b = 1; b <= blocks; b++) {
    const type = far && b === blocks ? 0 : r(8) === 0 ? 0 : r(4) === 0 ? 1 : 2;
    bits.put(b === blocks ? 1 : 0, 1).put(type, 2);
    if (type === 0) {
      const data = r.bytes(far && b === blocks ? 2100 * r(4) : r(5) ? r(400) : r(r(4) ? 5000 : 65536));
      bits.align().put(data.length, 16).put(data.length ^ 0xffff ^ (r(60) ? 0 : 1 << r(16)), 16).raw(data);
      made += data.length;
      continue;
    }
    let [litlens, distlens] = FIXED;
    if (type === 2) {
      ([litlens, distlens] = randomCodes(r));
      if (!randomHeader(r, bits, litlens, distlens)) break;
    }
    made = randomSymbols(r, bits, canonical(litlens), canonical(distlens), made, r(10) ? r(target / 40) : 0);
  }
  let data = bits.done();
  if (r(12) === 0) data = data.subarray(0, r(data.length + 1));
  else if (r(12) === 0 && data.length) data[r(data.length)] ^= 1 << r(8);
  return data;
}

function randomCodes(r) {
  const literals = r.sample([...Array(256).keys()], r.pick([0, 1, 2, 5, 40, 200, 256]));
  const lengths = r.sample(LENGTHS.map((_, i) => 257 + i), r(4) ? 1 + r(29) : 0);
  const symbols = r.sample([256, ...literals, ...lengths], 300), distances = r.sample([...Array(30).keys()], r(6) ? 1 + r(30) : r(2));
  const litlens = Array(286).fill(0), distlens = Array(30).fill(0);
  tree(r, symbols.length, 15).forEach((l, i) => { litlens[symbols[i]] = l; });
  if (distances.length) tree(r, distances.length, 15).forEach((l, i) => { distlens[distances[i]] = l; });
  if (r(25) === 0) { const code = r.pick([litlens, distlens]); code[r(code.length)] = r(16); } // over-subscribed, incomplete or unchanged
  return [litlens, distlens];
}

/** The header of a dynamic block, run-length coded in a random way. False if the damage leaves a length without a code. */
function randomHeader(r, bits, litlens, distlens) {
  let nlit = 286, ndist = 30;
  while (nlit > 257 && !litlens[nlit - 1]) nlit--;
  while (ndist > 1 && !distlens[ndist - 1]) ndist--;
  if (r(200) === 0) nlit = 287 + r(2);
  if (r(200) === 0) ndist = 31 + r(2);
  const all = [...litlens, 0, 0].slice(0, nlit).concat([...distlens, 0, 0].slice(0, ndist)), runs = [];
  for (let i = 0; i < all.length;) {
    let n = 1;
    while (i + n < all.length && all[i + n] === all[i]) n++;
    if (n >= 3 && all[i] === 0 && r(5)) { n = Math.min(n, 138); runs.push(n >= 11 ? [18, n - 11, 7] : [17, n - 3, 3]); }
    else if (n >= 3 && i && all[i] === all[i - 1] && r(5)) { n = Math.min(n, 6); runs.push([16, n - 3, 2]); }
    else { n = 1; runs.push([all[i], 0, 0]); }
    i += n;
  }
  if (r(80) === 0) runs.splice(r(runs.length + 1), 0, [16, 3, 2]);
  const used = [...new Set(runs.map(([symbol]) => symbol))];
  if (used.length === 1) used.push(used[0] ? 0 : 1);
  const lengths = Array(19).fill(0);
  tree(r, used.length, 7).forEach((l, i) => { lengths[used[i]] = l; });
  if (r(80) === 0) lengths[r(19)] = r(8);
  let count = 19;
  while (count > 4 && !lengths[ORDER[count - 1]]) count--;
  bits.put(nlit - 257, 5).put(ndist - 1, 5).put(count - 4, 4);
  for (const symbol of ORDER.slice(0, count)) bits.put(lengths[symbol], 3);
  const codes = canonical(lengths);
  for (const [symbol, extra, n] of runs) {
    if (!codes[symbol]) return false;
    bits.code(codes[symbol]).put(extra, n);
  }
  return true;
}

function randomSymbols(r, bits, literal, distance, made, count) {
  const literals = [], lengths = [], distances = [];
  literal.forEach((_, s) => { if (s < 256) literals.push(s); else if (s > 256) lengths.push(s); });
  distance.forEach((_, s) => distances.push(s));
  const matches = lengths.length && distances.length;
  for (let i = 0; i < count && made < 400000; i++) {
    if (literals.length && (!matches || !made || r(3))) { bits.code(literal[r.pick(literals)]); made++; continue; }
    if (!matches) break;
    const reachable = distances.filter((d) => d > 29 || DISTANCES[d][0] <= made), from = reachable.length && r(2000) ? reachable : distances;
    const length = r.pick(lengths), d = r(3) ? from[from.length - 1 - r(Math.min(3, from.length))] : r.pick(from); // mostly far ones
    if ((length > 285 || d > 29) && r(500)) continue; // symbols of the fixed code that mean nothing
    bits.code(literal[length]);
    if (length > 285) break;
    const [base, extra] = LENGTHS[length - 257];
    bits.put(r(1 << extra), extra).code(distance[d]);
    if (d > 29) break;
    const [near, more] = DISTANCES[d];
    let x = r(1 << more);
    if (near + x > made && near <= made && r(3000)) x = made - near;
    bits.put(x, more);
    made += base;
  }
  if (literal[256]) bits.code(literal[256]);
  return made;
}

// ---- streams zlib made, and damage -------------------------------------------------

/** Plain text of several kinds: words, runs, noise, few symbols, skewed symbols, repeats. */
export function randomPlain(r, size) {
  const n = r(size + 1);
  switch (r(6)) {
    case 0: { let s = ''; while (s.length < n) s += r.pick(['the ', 'stream ', 'of ', 'bytes ', 'window, ', 'match ', '\n', `${r(1e6)} `]); return Buffer.from(s.slice(0, n)); }
    case 1: return Buffer.alloc(n, r(256));
    case 2: return r.bytes(n);
    case 3: return Buffer.from(Array.from({ length: n }, () => 65 + r(4)));
    case 4: return Buffer.from(Array.from({ length: n }, () => Math.min(255, Math.floor(-Math.log(1 - r(1000) / 1000) * 12))));
    default: { const unit = r.bytes(1 + r(40)); return Buffer.alloc(n, unit); }
  }
}

/** `plain` compressed by zlib with random settings; sometimes in several flushed pieces. */
export function compress(r, plain, format) {
  const options = { level: r(10), strategy: r(5), memLevel: 1 + r(9), windowBits: 9 + r(7) };
  if (format !== 'raw') return (format === 'zlib' ? zlib.deflateSync : zlib.gzipSync)(plain, options);
  if (r(3)) return zlib.deflateRawSync(plain, options);
  const cut = r(plain.length + 1), finishFlush = r.pick([zlib.constants.Z_SYNC_FLUSH, zlib.constants.Z_FULL_FLUSH]);
  return Buffer.concat([zlib.deflateRawSync(plain.subarray(0, cut), { ...options, finishFlush }), zlib.deflateRawSync(plain.subarray(cut), options)]);
}

/** Wrap raw deflate data. The checks are right for `plain`. */
export const wrap = {
  zlib(deflate, plain) {
    let a = 1, b = 0;
    for (const byte of plain) { a = (a + byte) % 65521; b = (b + a) % 65521; }
    const check = Buffer.alloc(4);
    check.writeUInt32BE(b * 65536 + a);
    return Buffer.concat([Buffer.from([0x78, 0x9c]), deflate, check]);
  },
  /** `parts` may hold extra, name, comment (Buffers) and headerCrc (true) */
  gzip(deflate, plain, { extra, name, comment, headerCrc, text } = {}) {
    const flags = (text ? 1 : 0) | (headerCrc ? 2 : 0) | (extra ? 4 : 0) | (name ? 8 : 0) | (comment ? 16 : 0);
    const u16 = (n) => Buffer.from([n & 255, (n >> 8) & 255]);
    let header = Buffer.from([0x1f, 0x8b, 8, flags, 1, 2, 3, 4, 0, 3]);
    if (extra) header = Buffer.concat([header, u16(extra.length), extra]);
    for (const s of [name, comment]) if (s) header = Buffer.concat([header, s, Buffer.alloc(1)]);
    if (headerCrc) header = Buffer.concat([header, u16(zlib.crc32(header) & 0xffff)]);
    const trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(zlib.crc32(plain), 0);
    trailer.writeUInt32LE(plain.length % 2 ** 32, 4);
    return Buffer.concat([header, deflate, trailer]);
  },
};

export function randomGzip(r, plain) {
  const word = (n) => Buffer.from(r.bytes(r(n)).map((b) => b || 1));
  return wrap.gzip(zlib.deflateRawSync(plain), plain, {
    text: r(2) === 0, headerCrc: r(2) === 0, extra: r(2) ? r.bytes(r(300)) : undefined, name: r(2) ? word(20) : undefined, comment: r(2) ? word(90) : undefined,
  });
}

/** One to three small changes, most of them near the start, where the headers are. */
export function damage(r, data) {
  let d = Buffer.from(data);
  for (let n = 1 + r(3); n && d.length; n--) {
    const at = r(3) ? r(d.length) : r(Math.min(d.length, 40)), to = at + 1 + r(4);
    switch (r(7)) {
      case 0: case 1: d[at] ^= 1 << r(8); break;
      case 2: d[at] = r.pick([0, 255, 1, 127, 128]); break;
      case 3: d[at] = r(256); break;
      case 4: d = d.subarray(0, at); break;
      case 5: d = Buffer.concat([d.subarray(0, at), d.subarray(to)]); break;
      case 6: d = Buffer.concat([d.subarray(0, at), r.bytes(1 + r(4)), d.subarray(at)]); break;
    }
  }
  return d;
}

/** One random case for the differential test. */
export function randomCase(r) {
  const format = r.pick(['zlib', 'gzip', 'raw']), kind = r(14);
  if (kind === 0) {
    const start = { zlib: [0x78, 0x9c], gzip: [0x1f, 0x8b, 8, r(32)], raw: [] }[format];
    return { format, data: Buffer.concat([Buffer.from(r(4) ? start : []), r.bytes(r(200))]) };
  }
  if (kind < 6 || kind > 9) {
    const deflate = randomDeflate(r, kind > 9);
    if (format === 'raw') return { format, data: deflate };
    const ref = reference(deflate, 'raw'); // for the checksum
    return { format, data: wrap[format](ref.kind === 'done' ? deflate.subarray(0, ref.consumed) : deflate, ref.output ?? Buffer.alloc(0)) };
  }
  const plain = randomPlain(r, r(20) ? 3000 : 300000), data = format === 'gzip' && r(2) ? randomGzip(r, plain) : compress(r, plain, format);
  return { format, data: r(3) ? damage(r, data) : data };
}
