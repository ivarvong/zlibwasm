// Small worlds: sets of streams that can be tried without exception, and what the library must make of each according to tests/rfc.js, which
// knows nothing of the library or of zlib's code. tests/rfc.test.js takes the quick ones, tests/exhaustive.js all of them.
import { Inflater, InflateError, inflateSync } from '../lib/index.js';
import { adler32, asZlib, crc32, decode } from './rfc.js';
import { body, distanceBits, distanceParts, gzipWrap, lengthBits, meaning, random, randomBlocks, randomLengths, zlibWrap } from './rfc-encode.js';

const codes = { TRUNCATED: 'truncated', CORRUPT: 'corrupt', NEEDS_DICTIONARY: 'dictionary', OUTPUT_LIMIT: 'limit', SIZE_MISMATCH: 'mismatch' };
const kindOf = (error) => { if (error instanceof InflateError && codes[error.code]) return codes[error.code]; throw error; };
const same = (a, b) => a.length === b.length && Buffer.compare(a, b) === 0;

// Feeds data cut at the given places. `at` is the end of the piece with which the verdict came.
export function drive(inflater, format, data, cuts = [], budget = 65536, options = {}) {
  const parts = [];
  let at, pushed = 0, used = 0, kind = 'truncated';
  inflater.reset();
  inflater.start(format, options);
  try {
    feeding: for (at of [...cuts, data.length]) {
      do {
        pushed += inflater.push(data.subarray(pushed, at));
        let state;
        do {
          state = inflater.step(budget);
          if (inflater.output.length > budget || inflater.consumed - used > budget) throw new Error('a step went over its budget');
          used = inflater.consumed;
          if (inflater.output.length > 0) parts.push(inflater.output.slice());
        } while (state === 'more');
        if (state === 'done') { kind = 'done'; break feeding; }
      } while (pushed < at);
    }
  } catch (error) {
    kind = kindOf(error);
    parts.push(inflater.output.slice());
  }
  return { kind, at, pushed, output: parts.length === 1 ? parts[0] : Buffer.concat(parts), consumed: inflater.consumed, unread: inflater.unread.length };
}

export class Judge {
  inflater = new Inflater(); // the same one for every stream, so that whatever a stream leaves behind meets the next
  count = { streams: 0, done: 0, truncated: 0, corrupt: 0, dictionary: 0 };
  differences = [];

  // ways: 'whole', 'sync' (inflateSync), 'bytes' (one at a time, where the verdict must come with the very byte that settles it), 'splits' (every
  // split in two), 'limits' (maxOutput and expectedSize at and around the size), or a list of cuts. want: what the stream should give, if the caller knows better than to ask decode() alone.
  check(format, data, ways = ['whole'], { want, budget } = {}) {
    const rfc = decode(format, data);
    const kind = rfc.why === 'needs a dictionary' && rfc.by <= data.length * 8 ? 'dictionary' : asZlib(rfc, data);
    this.count.streams++;
    this.count[kind]++;
    const complain = (way, got) => this.differences.push({ format, data: Buffer.from(data).toString('hex'), way, rfc: `${kind}${rfc.why ? ` (${rfc.why})` : ''}`, got });
    if (want && (rfc.kind !== 'done' || !same(rfc.output, want))) complain('tests/rfc.js itself', 'does not say what the stream was made to say');
    const compare = (way, got, at) => {
      if (got.kind !== kind) complain(way, got.kind);
      else if (!same(got.output, rfc.output)) complain(way, `other output: ${got.output.length} bytes, not ${rfc.output.length}`);
      else if (kind === 'done' && got.consumed !== rfc.consumed) complain(way, `end at ${got.consumed}, not ${rfc.consumed}`);
      else if (kind === 'done' && at && got.unread !== got.pushed - rfc.consumed) complain(way, `${got.unread} bytes unread`);
      else if (at && kind !== 'truncated' && got.at !== at) complain(way, `verdict after ${got.at} bytes, not ${at}`);
    };
    const settled = kind === 'done' ? rfc.consumed : Math.ceil(rfc.by / 8);
    for (const way of ways) {
      if (way === 'sync') {
        try { compare(way, { kind: 'done', ...inflateSync(data, format) }); } catch (error) {
          if (kindOf(error) !== kind) complain(way, kindOf(error));
        }
      } else if (way === 'limits') {
        const size = rfc.output.length, cuts = [data.length >> 1];
        for (const limit of [size - 1, size, size + 1].filter((n) => n >= 0)) {
          const most = drive(this.inflater, format, data, cuts, budget, { maxOutput: limit }), exact = drive(this.inflater, format, data, cuts, budget, { expectedSize: limit });
          if (most.kind !== (limit < size ? 'limit' : kind) || most.output.length > limit) complain(`maxOutput ${limit} of ${size}`, `${most.kind}, ${most.output.length} bytes`);
          if (exact.kind !== (limit < size || (limit > size && kind === 'done') ? 'mismatch' : kind) || exact.output.length > limit) complain(`expectedSize ${limit} of ${size}`, `${exact.kind}, ${exact.output.length} bytes`);
        }
      } else if (way === 'splits') {
        for (let cut = 1; cut < data.length; cut++) compare(`cut at ${cut}`, drive(this.inflater, format, data, [cut], budget), settled <= cut ? cut : data.length);
      } else {
        const cuts = way === 'whole' ? [] : way === 'bytes' ? Array.from({ length: Math.max(0, data.length - 1) }, (_, i) => i + 1) : way;
        compare(`cut at ${way}`, drive(this.inflater, format, data, cuts, budget), cuts.find((cut) => cut >= settled) ?? data.length);
      }
    }
    return kind;
  }
}

export const wrap = (format, raw, output, options) =>
  format === 'raw' ? raw : format === 'zlib' ? zlibWrap(raw, adler32(output), options) : gzipWrap(raw, crc32(output), output.length, options);

const noise = (seed, n) => { const r = random(seed); return Uint8Array.from({ length: n }, () => r(256)); };
const join = (...parts) => Uint8Array.from(parts.flatMap((p) => [...p]));
const spread = (size, lengths) => { const out = new Array(size).fill(0); for (const [symbol, length] of Object.entries(lengths)) out[symbol] = length; return out; };
const someBits = (r, n) => Array.from({ length: n }, () => r(2)).join('');

// All lists of n numbers below k. The list is reused.
function* tuples(k, n) {
  const t = new Array(n).fill(0);
  for (;;) {
    yield t;
    let i = 0;
    while (i < n && ++t[i] === k) t[i++] = 0;
    if (i === n) return;
  }
}

// Every complete code of n symbols, as its lengths in rising order: at each depth of the tree some nodes become codes and the others split in two.
export function* completeCodes(n, open = 2, depth = 1, lengths = []) {
  const left = n - lengths.length;
  if (open === left) yield [...lengths, ...new Array(left).fill(depth)];
  if (open < left && depth < 15) for (let codes = 0; codes < open; codes++) yield* completeCodes(n, (open - codes) * 2, depth + 1, [...lengths, ...new Array(codes).fill(depth)]);
}

// Tokens that use every symbol that has a code, and every distance after every length symbol, with any extra bits.
function everySymbol(r, literals, distances) {
  const list = [], far = [...distances.keys()].filter((s) => distances[s] > 0);
  for (const symbol of literals.keys()) {
    if (literals[symbol] === 0 || symbol === 256) continue;
    if (symbol < 256) list.push(symbol);
    else for (const distance of far) list.push({ symbol, extra: someBits(r, lengthBits(symbol)), distance, distanceExtra: someBits(r, distanceBits(distance)) });
  }
  return [...list, ...list.toReversed().filter((x) => typeof x === 'number')];
}

export function damaged(r, data) {
  if (r.chance(0.3)) return data.subarray(0, r(data.length + 1));
  data = Uint8Array.from(data);
  for (let n = 1 + r(3); n > 0; n--) { const i = r(data.length * 8); data[i >> 3] ^= 1 << (i & 7); }
  return data;
}

const eight = [0, 8, 0, 247, 255, 1, 2, 3, 4, 5, 6, 7, 8]; // a stored block, so that short distances have something to reach
const wave = Array.from({ length: 64 }, (_, i) => i * 37 % 256);
const far = body([{ fixed: [...wave, ...new Array(128).fill([256, 64])] }, { stored: [] }], { open: true }); // 32 KiB of history in few bytes

// Each world yields [format, data, ways, { want, budget }]. Data may be reused for the next one.
export const worlds = {
  // Every string of up to `bytes` bytes, bare or after a header.
  *strings({ bytes = 3, header = [], format = 'raw' } = {}) {
    for (let n = 0; n <= bytes; n++) {
      const data = Uint8Array.from([...header, ...new Array(n).fill(0)]);
      for (let v = 0; v < 256 ** n; v++) {
        for (let i = 0; i < n; i++) data[header.length + i] = v >>> (8 * i);
        yield [format, data, n < 2 || v % 64 === 0 ? ['whole', 'sync', 'bytes'] : ['whole']];
      }
    }
  },
  *zlibStrings({ bytes = 3 } = {}) { yield* worlds.strings({ bytes, header: [0x78, 0x9c], format: 'zlib' }); },
  *gzipStrings({ bytes = 3 } = {}) { yield* worlds.strings({ bytes, header: [31, 139, 8, 0, 0, 0, 0, 0, 0, 255], format: 'gzip' }); },

  // A last block with the fixed codes and every pattern of `bits` bits in it. The zeros that follow end the block wherever that is possible.
  *fixed({ bits = 24 } = {}) {
    const data = Uint8Array.from([...eight, ...new Array(Math.ceil((bits + 3) / 8) + 1).fill(0)]);
    for (let v = 0; v < 2 ** bits; v++) {
      for (let i = eight.length, rest = v * 8 + 3; i < data.length; i++, rest = Math.floor(rest / 256)) data[i] = rest % 256;
      yield ['raw', data, v % 64 === 0 ? ['whole', 'sync', 'bytes'] : ['whole']];
    }
  },

  // Every zlib header, every method and flags of gzip, every value of its other bytes, and every set of its fields, cut everywhere.
  *headers({ step = 1 } = {}) {
    for (let v = 0; v < 65536; v += step) {
      yield ['zlib', Uint8Array.of(v >> 8, v & 255, 3, 0, 0, 0, 0, 1), ['whole', 'bytes']];
      yield ['gzip', Uint8Array.of(31, 139, v >> 8, v & 255, 1, 2, 3, 4, 5, 6, 1, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0), ['whole', 'bytes']];
    }
    for (let at = 0; at < 10; at++) for (let v = 0; v < 256; v++) yield ['gzip', Uint8Array.of(31, 139, 8, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0).with(at, v), ['whole']];
    const names = [undefined, [], [65], [200, 10, 255]];
    for (const extra of [undefined, [], [0], [1, 2, 3, 0, 5]]) for (const name of names) for (const comment of names) for (const headerCrc of [undefined, crc32, () => 0x1234]) {
      const data = gzipWrap([3, 0], 0, 0, { text: name === comment, extra, name, comment, headerCrc });
      for (let end = 0; end <= data.length; end++) yield ['gzip', data.subarray(0, end), end === data.length ? ['whole', 'splits', 'bytes'] : ['whole']];
    }
  },

  // Every code length code with up to `longest` bits for six of the symbols: with lengths said in it that make a sound block, and with noise.
  *codeLengthCodes({ longest = 7 } = {}) {
    const literals = spread(257, { 256: 1 }), more = spread(257, { 65: 2, 66: 2, 67: 2, 256: 2 });
    const plans = [
      { literals, distances: [0], plan: [[18, 138], [18, 118], 1, 0] },
      { literals, distances: [1, 1], plan: [[18, 138], [18, 118], 1, 1, 1] },
      { literals: more, distances: [2, 2, 2, 2], plan: [[18, 65], 2, 2, 2, [18, 138], [18, 50], 2, 2, [16, 3]] }, // one repeat across the border
      { literals: more, distances: [2, 2, 2, 2], plan: [...more, 2, [16, 3]] },
      { literals, distances: spread(5, {}), plan: [[17, 6], ...new Array(25).fill([17, 10]), 1, [17, 5]] },
      { literals, distances: [0], plan: [...literals, 0] },
    ];
    let n = 0;
    for (const [a, b, c, d, e, f] of tuples(longest + 1, 6)) {
      const codeLengths = spread(19, { 0: a, 1: b, 2: c, 16: d, 17: e, 18: f });
      const fits = plans.filter(({ plan }) => plan.every((p) => codeLengths[p[0] ?? p] > 0));
      if (fits.length > 0) yield ['raw', join(body([{ dynamic: [], ...fits[n % fits.length], codeLengths }]), noise(n, 6)), ['whole']];
      const random = body([{ dynamic: [], literals, distances: [0], plan: [], codeLengths, hlit: n % 32, hdist: n % 31, hclen: 15, unfinished: true }]);
      yield ['raw', join(random, noise(n, 50)), ['whole']];
      n++;
    }
  },

  // Every code, sound or not, with lengths up to `longest` for `symbols` symbols, as the literal/length code and as the distance code.
  *fewSymbols({ longest = 15, symbols = 5 } = {}) {
    let n = 0;
    for (const t of tuples(longest + 1, symbols)) {
      const l = spread(286, Object.fromEntries(t.map((length, i) => [[256, 257, 65, 285, 0][i], length]))), d = spread(5, t);
      for (const [literals, distances] of [[l, [1]], [spread(286, { 0: 3, 65: 3, 66: 3, 67: 3, 256: 3, 257: 3, 284: 3, 285: 3 }), d]]) {
        const dynamic = [...literals.keys()].filter((s) => s < 256 && literals[s] > 0);
        if (literals[257] > 0) distances.forEach((length, distance) => { if (length > 0) dynamic.push({ symbol: 257, distance, distanceExtra: '1'.repeat(distanceBits(distance)) }); });
        yield ['raw', join(eight, body([{ dynamic, literals, distances, unfinished: literals[256] === 0 }]), noise(n, 8)), n % 16 === 0 ? ['whole', 'bytes'] : ['whole']];
      }
      n++;
    }
  },

  // Every complete code of up to `most` symbols, given to symbols at random; the same with a code dropped, added, or made longer. All codes are used.
  *completeCodes({ most = 14 } = {}) {
    let n = 0;
    for (let size = 2; size <= most; size++) for (const complete of completeCodes(size)) for (const change of [undefined, undefined, 'drop', 'add', 'longer']) {
      const r = random(++n);
      const code = change === 'drop' ? complete.with(r(size), 0) : change === 'add' ? [...complete, 1 + r(15)] : change === 'longer' ? complete.with(-1, Math.min(15, complete.at(-1) + 1)) : [...complete];
      for (const which of ['literals', 'distances']) {
        const given = spread(which === 'literals' ? 286 : 30, which === 'literals' ? { 256: code[0] } : {});
        for (const length of code.slice(which === 'literals' ? 1 : 0)) { let s; do s = r(given.length); while (given[s] > 0 || s === 256); given[s] = length; }
        const [literals, distances] = which === 'literals' ? [given, spread(30, { [r(30)]: 1, [r(30)]: 1 })] : [spread(286, { 0: 3, 65: 3, 255: 3, 256: 3, 257: 3, 270: 3, 284: 3, 285: 3 }), given];
        yield ['raw', join(far, body([{ dynamic: everySymbol(r, literals, distances), literals, distances, unfinished: literals[256] === 0 }]), noise(n, 4)), size < 8 ? ['whole', 'bytes'] : ['whole'], { budget: r.chance(0.2) ? 1 + r(300) : undefined }];
      }
    }
  },

  // Every length, said in every way, at every distance symbol with the first, last and middle values of its extra bits, the first copy reaching
  // back exactly to the first byte of the output; and one that wants a byte more than there is.
  *symbols({ distances = 30 } = {}) {
    const lengths = [...Array.from({ length: 256 }, (_, i) => i + 3), 'long 284'];
    const before = noise(1, 32768);
    for (let symbol = 0; symbol < distances; symbol++) {
      const extra = distanceBits(symbol), most = 2 ** extra - 1;
      for (const rest of new Set([0, 1, most >> 1, (most >> 1) + 1, most - 1, most].filter((x) => x >= 0 && x <= most))) {
        let distance = 1;
        while (distanceParts(distance).symbol !== symbol) distance += distanceParts(distance).extra === 0 ? 1 : 2 ** distanceParts(distance).extra;
        distance += rest;
        const r = random(distance), copies = lengths.map((length) => (length === 'long 284' ? [258, distance, 284] : [length, distance])).sort(() => r(3) - 1);
        const codes = { literals: randomLengths(r, 286, [...Array(29).keys()].map((s) => s + 257).concat(256, 7), 15), distances: randomLengths(r, 30, [...Array(30).keys()], 15) };
        for (const block of [{ fixed: copies }, { dynamic: copies, ...codes }]) {
          const blocks = [{ stored: before.subarray(0, distance) }, block], data = body(blocks);
          yield ['raw', data, ['whole', [data.length - 1 - r(300)]], { want: meaning(blocks), budget: r.chance(0.3) ? 200 + r(5000) : undefined }];
          yield ['raw', body([{ stored: before.subarray(0, distance - 1) }, block]), ['whole']];
        }
      }
    }
  },

  // Streams with every kind of block, whole, cut at every byte, split in two everywhere, and with every single bit turned.
  *cuts({ streams = 60, size = 8, seed = 1 } = {}) {
    for (let i = 0; i < streams; i++) {
      const r = random(seed * 1000 + i), format = ['raw', 'zlib', 'gzip'][i % 3];
      const blocks = [{ stored: [], pad: r(32) }, { stored: noise(i, 1 + r(9)), pad: r(32) }, { fixed: [r(256), [3 + r(256), 1 + r(2)], 200] }, ...randomBlocks(r, { blocks: 2, size, dictionary: 4 })].slice(i % 4 === 3 ? 3 : 0);
      if (i % 4 === 3) blocks.unshift({ stored: noise(i, 4) }); // what the random blocks count on
      const output = meaning(blocks), data = wrap(format, body(blocks, { pad: r(256) }), output, format === 'gzip' ? { extra: [1, 2], name: [66], comment: [67], headerCrc: crc32 } : {});
      yield [format, data, ['whole', 'sync', 'splits', 'bytes'], { want: output }];
      yield [format, join(data, noise(i, 5)), ['whole', 'sync', 'splits', 'bytes'], { want: output, budget: 1 + r(20) }];
      for (let end = 0; end < data.length; end++) yield [format, data.subarray(0, end), ['whole', 'sync']];
      for (let bit = 0; bit < data.length * 8; bit++) yield [format, data.with(bit >> 3, data[bit >> 3] ^ (1 << (bit & 7))), ['whole', 'bytes']];
    }
  },

  // Streams of some 100 KB, so that the window moves many times, with copies from as far back as there is.
  *long({ streams = 300 } = {}) {
    for (let i = 0; i < streams; i++) {
      const r = random(7e6 + i), blocks = [{ stored: noise(i, r(40000)) }, ...randomBlocks(r, { blocks: 1 + r(3), size: 1500 })], output = meaning(blocks), data = body(blocks);
      yield ['raw', data, ['whole', [r(data.length)], 'limits'], { want: output, budget: r.chance(0.5) ? 1000 + r(64536) : undefined }];
    }
  },

  // Unusual streams without end, each sound and then damaged in some ways, in random pieces and steps.
  *random({ seed = 1, streams = Infinity } = {}) {
    for (let i = 0; i < streams; i++) {
      const r = random(seed * 1e6 + i), blocks = randomBlocks(r, { size: r.pick([1, 4, 12, 40]) }), output = meaning(blocks), format = r.pick(['raw', 'zlib', 'gzip']);
      const options = format === 'zlib' ? { cmf: r(8) * 16 + 8, level: r(4) } : {
        text: r.chance(0.5), extra: r.chance(0.3) ? noise(i, r(5)) : undefined, name: r.chance(0.3) ? [65, 200] : undefined, comment: r.chance(0.3) ? [] : undefined,
        headerCrc: r.chance(0.3) ? crc32 : undefined, time: r(2 ** 32), xfl: r(256), os: r(256),
      };
      const sound = join(wrap(format, body(blocks, { pad: r(256) }), output, options), noise(i, r.pick([0, 0, 1, 9])));
      for (const data of [sound, damaged(r, sound), damaged(r, sound), damaged(r, sound)]) {
        const cuts = Array.from({ length: r(6) }, () => r(data.length + 1)).sort((a, b) => a - b);
        yield [format, data, ['whole', cuts, r.pick(['sync', 'bytes', 'limits'])], { want: data === sound ? output : undefined, budget: r.chance(0.5) ? 1 + r(r.pick([4, 300, 65536])) : undefined }];
      }
    }
  },
};
