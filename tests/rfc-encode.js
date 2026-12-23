// Writes deflate streams from a description, so that a test can say exactly which legal but unusual (or illegal) stream it wants. It shares no
// table with tests/rfc.js: codes and the ranges of length and distance symbols are worked out in another way here, so a slip shows as a difference.
//
// body(blocks, options) gives the bytes. Blocks are
//   { stored: bytes, pad = 0, nlen }                    pad: the bits before LEN; nlen: a wrong complement
//   { fixed: tokens }
//   { dynamic: tokens, literals, distances, ... }       two arrays of code lengths; see dynamicHeader for the rest
//   { bits: '0110' }                                    anything, in the order in which it is sent
// and tokens are a literal (a number), [length, distance], [length, distance, symbol] to pick 284 or 285 for a length of 258, or { bits } or
// { symbol, extra, distance, distanceExtra } to send symbols as such. A block with `unfinished` has no end code. The last block is marked as the last
// unless options.open is set.

export class Bits {
  bytes = []; count = 0;
  put(value, n) { for (let i = 0; i < n; i++) this.bit(Math.floor(value / 2 ** i) % 2); return this; } // least significant bit first
  bit(b) { if (this.count % 8 === 0) this.bytes.push(0); if (b) this.bytes[this.count >> 3] |= 1 << (this.count & 7); this.count++; }
  word(text) { for (const c of text) this.bit(c === '1' ? 1 : 0); return this; }
  align(pad = 0) { for (; this.count % 8 !== 0; pad >>= 1) this.bit(pad & 1); return this; }
  done() { return Uint8Array.from(this.bytes); }
}

// Symbols in the order of (length, symbol) share out the interval from 0 to 1: a code is the binary fraction at which its share starts.
export function words(lengths) {
  const out = [];
  let at = 0;
  for (let length = 1; length <= 15; length++) for (let symbol = lengths.indexOf(length); symbol >= 0; symbol = lengths.indexOf(length, symbol + 1)) {
    out[symbol] = Math.floor(at * 2 ** length).toString(2).padStart(length, '0').slice(-length);
    at += 2 ** -length;
  }
  return out;
}

// Which symbol says this length or distance, and with which extra bits: found by walking through the ranges, which double after every `step` symbols.
function walk(value, base, flat, step) {
  for (let symbol = 0, from = base; ; symbol++) {
    const extra = symbol < flat ? 0 : Math.floor((symbol - flat) / step);
    if (value < from + 2 ** extra) return { symbol, extra, rest: value - from };
    from += 2 ** extra;
  }
}
export const lengthParts = (length) => (length === 258 ? { symbol: 285, extra: 0, rest: 0 } : ((p) => ({ ...p, symbol: p.symbol + 257 }))(walk(length, 3, 4, 4)));
export const distanceParts = (distance) => walk(distance, 1, 2, 2);
export const lengthBits = (symbol) => (symbol < 261 || symbol === 285 ? 0 : Math.floor((symbol - 261) / 4));
export const distanceBits = (symbol) => (symbol < 2 ? 0 : Math.floor((symbol - 2) / 2));

export const fixedLiterals = [[144, 8], [112, 9], [24, 7], [8, 8]].flatMap(([n, length]) => new Array(n).fill(length));
export const fixedDistances = new Array(32).fill(5);

export function tokens(out, list, literals, distances) {
  const lit = words(literals), dist = words(distances);
  const send = (word) => { if (word === undefined) throw new Error('no code for a symbol'); out.word(word); };
  for (const t of list) {
    if (typeof t === 'number') send(lit[t]);
    else if (Array.isArray(t)) {
      const l = t[2] === 284 ? { symbol: 284, extra: 5, rest: 31 } : lengthParts(t[0]), d = distanceParts(t[1]);
      send(lit[l.symbol]); out.put(l.rest, l.extra);
      send(dist[d.symbol]); out.put(d.rest, d.extra);
    } else if (t.bits !== undefined) out.word(t.bits);
    else {
      send(lit[t.symbol]); out.word(t.extra ?? '');
      if (t.distance !== undefined) { send(dist[t.distance]); out.word(t.distanceExtra ?? ''); }
    }
  }
}

const order = [16, 17, 18, 0, 8, ...[1, 2, 3, 4, 5, 6, 7].flatMap((n) => [8 - n, 8 + n])];

// literals and distances: code lengths as they are sent, so their number is HLIT + 257 and HDIST + 1. plan: how the code lengths are said, as
// numbers and [16 | 17 | 18, times]; without one, briefly. codeLengths: the 19 lengths of the code for the plan. hclen, hlit, hdist: raw values.
export function dynamicHeader(out, { literals, distances, plan = shortPlan([...literals, ...distances]), codeLengths, hclen, hlit = literals.length - 257, hdist = distances.length - 1 }) {
  codeLengths ??= flat(19, new Set(plan.map((p) => (Array.isArray(p) ? p[0] : p))));
  let last = 18;
  while (last > 3 && codeLengths[order[last]] === 0) last--;
  hclen ??= last - 3;
  out.put(hlit, 5).put(hdist, 5).put(hclen, 4);
  for (let i = 0; i < hclen + 4; i++) out.put(codeLengths[order[i]], 3);
  const w = words(codeLengths);
  for (const p of plan) {
    const [symbol, times] = Array.isArray(p) ? p : [p];
    if (w[symbol] === undefined) throw new Error(`no code for code length ${symbol}`);
    out.word(w[symbol]);
    if (symbol === 16) out.put(times - 3, 2); else if (symbol === 17) out.put(times - 3, 3); else if (symbol === 18) out.put(times - 11, 7);
  }
}

// A complete code with lengths as equal as can be for the given symbols, at least two of them.
export function flat(size, symbols) {
  const lengths = new Array(size).fill(0), list = [...symbols].sort((a, b) => a - b);
  for (let s = 0; list.length < 2; s++) if (!list.includes(s)) list.push(s);
  const short = Math.floor(Math.log2(list.length)), long = list.length - 2 ** short; // `long` of the short codes are split in two
  list.forEach((s, i) => { lengths[s] = i < 2 ** short - long ? short : short + 1; });
  return lengths;
}

export function body(blocks, { open = false, pad = 0 } = {}) {
  const out = new Bits();
  blocks.forEach((b, i) => {
    if (b.bits !== undefined) return out.word(b.bits);
    out.bit(b.last ?? (!open && i === blocks.length - 1 ? 1 : 0));
    if (b.stored) {
      out.put(0, 2).align(b.pad).put(b.stored.length, 16).put(b.nlen ?? 65535 - b.stored.length, 16);
      for (const byte of b.stored) out.put(byte, 8);
    } else if (b.fixed) {
      out.put(1, 2);
      tokens(out, b.fixed, fixedLiterals, fixedDistances);
      if (!b.unfinished) out.word('0000000');
    } else {
      out.put(2, 2);
      dynamicHeader(out, b);
      tokens(out, b.dynamic, b.literals, b.distances);
      if (!b.unfinished) out.word(words(b.literals)[256]);
    }
  });
  return out.align(pad).done();
}

// What the tokens say, worked out without the bits.
export function meaning(blocks, dictionary = []) {
  const out = [...dictionary];
  for (const b of blocks) {
    if (b.stored) for (const byte of b.stored) out.push(byte);
    for (const t of b.fixed ?? b.dynamic ?? []) {
      if (typeof t === 'number') out.push(t);
      else for (let i = 0; i < t[0]; i++) out.push(out[out.length - t[1]]);
    }
  }
  return Uint8Array.from(out.slice(dictionary.length));
}

export function random(seed) { // xorshift32
  let x = (Math.imul(seed ^ 0x5bd1e995, 0x9e3779b1) ^ 0x2545f491) | 0 || 1;
  const next = () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x >>> 0; };
  for (let i = 0; i < 8; i++) next();
  const below = (n) => Math.floor(next() / 2 ** 32 * n);
  return Object.assign(below, { chance: (p) => next() / 2 ** 32 < p, pick: (list) => list[below(list.length)] });
}

// A complete code with `count` symbols and lengths up to `max`, by splitting leaves of the tree at random: mostly lopsided, unlike what encoders make.
export function randomLengths(r, size, used, max) {
  const leaves = [0];
  const deep = r.chance(0.3);
  while (leaves.length < used.length) {
    let i = deep ? leaves.length - 1 - r(Math.min(2, leaves.length)) : r(leaves.length);
    for (let n = 0; leaves[i] >= max; n++) i = n < 50 ? r(leaves.length) : leaves.findIndex((l) => l < max);
    leaves[i]++;
    leaves.push(leaves[i]);
  }
  const lengths = new Array(size).fill(0);
  for (const symbol of used) lengths[symbol] = leaves.splice(r(leaves.length), 1)[0];
  return lengths;
}

// Says the code lengths as briefly as a greedy encoder does.
export function shortPlan(lengths) {
  const plan = [];
  for (let i = 0; i < lengths.length;) {
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === lengths[i]) run++;
    const again = i > 0 && lengths[i - 1] === lengths[i] && lengths[i] !== 0;
    const p = run < 3 || !(again || lengths[i] === 0) ? lengths[i] : again ? [16, Math.min(run, 6)] : run < 11 ? [17, run] : [18, Math.min(run, 138)];
    plan.push(p);
    i += Array.isArray(p) ? p[1] : 1;
  }
  return plan;
}

// Says the code lengths in a random way: repeats of any allowed count, or none where an encoder would use one.
function randomPlan(r, lengths) {
  const plan = [], lazy = r.chance(0.2) ? 1 : 0.15;
  for (let i = 0; i < lengths.length;) {
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === lengths[i]) run++;
    const ways = [];
    if (lengths[i] === 0 && run >= 11) ways.push([18, 11 + r(Math.min(run, 138) - 10)], [18, Math.min(run, 138)]);
    if (lengths[i] === 0 && run >= 3) ways.push([17, 3 + r(Math.min(run, 10) - 2)]);
    if (i > 0 && lengths[i - 1] === lengths[i] && run >= 3) ways.push([16, 3 + r(Math.min(run, 6) - 2)]);
    const way = ways.length > 0 && (run > 20 || !r.chance(lazy)) ? r.pick(ways) : lengths[i];
    plan.push(way);
    i += Array.isArray(way) ? way[1] : 1;
  }
  return plan;
}

// A few blocks of any kind that together are legal. size: about how many tokens a block has.
export function randomBlocks(r, { blocks = 1 + r(4), size = 12, dictionary = 0 } = {}) {
  let have = dictionary;
  const list = [];
  const some = () => {
    const n = r(size * 2), out = [], copies = r(3), alphabet = r.pick([2, 8, 256]);
    for (let i = 0; i < n; i++) {
      if (have > 0 && r(3) < copies) {
        const length = r.chance(0.1) ? 258 : 3 + r(r.pick([4, 32, 256]));
        const d = r.chance(0.2) ? Math.min(have, 32768) : 1 + r(Math.min(have, 32768, r.pick([4, 64, 32768])));
        out.push(length === 258 && r.chance(0.5) ? [258, d, 284] : [length, d]);
        have += length;
      } else { out.push(r(alphabet)); have++; }
    }
    return out;
  };
  for (let i = 0; i < blocks; i++) {
    const type = r(5);
    if (type === 0) {
      const stored = Uint8Array.from({ length: r.chance(0.3) ? 0 : r(size * 3) }, () => r(256));
      have += stored.length;
      list.push({ stored, pad: r(256) });
    } else if (type === 1) list.push({ fixed: some() });
    else {
      const dynamic = some(), lit = new Set([256]), dist = new Set();
      for (const t of dynamic) {
        if (typeof t === 'number') lit.add(t);
        else { lit.add(t[2] ?? lengthParts(t[0]).symbol); dist.add(distanceParts(t[1]).symbol); }
      }
      for (let n = r.pick([0, 0, 1, 5, 40]); n > 0; n--) lit.add(r(286));
      for (let n = r.pick([0, 0, 0, 1, 12]); n > 0; n--) dist.add(r(30));
      let literals, distances;
      if (lit.size === 1) { literals = new Array(286).fill(0); literals[256] = 1; } else literals = randomLengths(r, 286, [...lit], r.chance(0.3) ? Math.max(9, 15 - r(7)) : 15);
      if (dist.size < 2) { distances = new Array(30).fill(0); for (const s of dist) distances[s] = 1; } else distances = randomLengths(r, 30, [...dist], 15);
      literals = literals.slice(0, r.chance(0.2) ? 257 + Math.max(literals.findLastIndex((l) => l > 0) - 256, r(30)) : Math.max(257, literals.findLastIndex((l) => l > 0) + 1));
      distances = distances.slice(0, r.chance(0.2) ? 1 + Math.max(distances.findLastIndex((l) => l > 0), r(30)) : Math.max(1, distances.findLastIndex((l) => l > 0) + 1));
      const plan = randomPlan(r, [...literals, ...distances]), said = new Set(plan.map((p) => (Array.isArray(p) ? p[0] : p)));
      for (let n = r.pick([0, 0, 2, 19]); n > 0 || said.size < 2; n--) said.add(r(19));
      const codeLengths = randomLengths(r, 19, [...said], 7);
      list.push({ dynamic, literals, distances, plan, codeLengths, hclen: r.chance(0.1) ? 15 : undefined });
    }
  }
  return list;
}

const bytes = (value, n) => Array.from({ length: n }, (_, i) => Math.floor(value / 256 ** i) % 256);

// Wrappers with their checksums given by the caller, so that this file needs none of its own.
export const zlibWrap = (data, adler, { cmf = 0x78, level = 0, id } = {}) => {
  const flg = level * 64 + (id === undefined ? 0 : 32);
  return Uint8Array.from([cmf, flg + (31 - (cmf * 256 + flg) % 31) % 31, ...(id === undefined ? [] : bytes(id, 4).reverse()), ...data, ...bytes(adler, 4).reverse()]);
};
export const gzipHeader = ({ text = false, extra, name, comment, headerCrc, time = 0, xfl = 0, os = 255 } = {}) => {
  const flags = (text ? 1 : 0) + (headerCrc ? 2 : 0) + (extra ? 4 : 0) + (name ? 8 : 0) + (comment ? 16 : 0);
  const head = [31, 139, 8, flags, ...bytes(time, 4), xfl, os, ...(extra ? [...bytes(extra.length, 2), ...extra] : []), ...(name ? [...name, 0] : []), ...(comment ? [...comment, 0] : [])];
  return headerCrc ? [...head, ...bytes(headerCrc(head) % 65536, 2)] : head;
};
export const gzipWrap = (data, crc, length, header) => Uint8Array.from([...gzipHeader(header), ...data, ...bytes(crc, 4), ...bytes(length, 4)]);
