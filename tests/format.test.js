// The formats: every rule of the three RFCs that a stream can break or strain,
// one stream each. zlib has the last word on all of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Inflater, inflateSync } from '../lib/index.js';
import { assemble, constants, expand, parse } from '../tools/wat.js';
import { check, run } from './check.js';
import { Bits, ORDER, canonical, compress, dynamicHeader, random, randomPlain, wrap } from './streams.js';

const inflater = new Inflater(), r = random(1);
const junk = Buffer.from([0, 1, 2, 3]); // starts with 0, which ends a gzip file for Node

/** Check one stream, also with junk behind it, and that it fares as named here, for the reason given. */
function expect(outcome, data, format = 'raw', why) {
  if (why) assert.throws(() => inflateSync(data, format), why);
  for (const d of [data, Buffer.concat([data, junk])]) {
    const { kind, code } = check(r, inflater, { data: d, format });
    if (outcome === 'truncated' && d !== data) continue; // the junk may complete it
    assert.equal(code ?? kind, { ok: 'done', truncated: 'TRUNCATED', corrupt: 'CORRUPT' }[outcome] ?? outcome);
  }
}
const fixed = () => new Bits().put(1, 1).put(1, 2), LETTER = (n) => [0x30 + 65 + n, 8], END = [0, 7];
const stored = (bits, last, data, complement = data.length ^ 0xffff) => bits.put(last, 1).put(0, 2).align().put(data.length, 16).put(complement, 16).raw(data);

test('stored blocks: empty, full, chained, at every bit offset, bad length', () => {
  const full = r.bytes(65535);
  expect('ok', stored(new Bits(), 1, []).done());
  expect('ok', stored(stored(stored(stored(new Bits(), 0, []), 0, full), 0, []), 1, [7]).done());
  expect('corrupt', stored(new Bits(), 1, [1, 2, 3], 0).done());
  for (let n = 0; n < 9; n++) {
    const bits = new Bits().put(0, 1).put(1, 2);
    for (let i = 0; i < n; i++) bits.code([400 + i, 9]); // literals of 9 bits shift the end by one bit each
    expect('ok', stored(bits.code(END), 1, [1, 2, 3]).done());
  }
});

test('the fixed code: symbols without a meaning, reserved block type', () => {
  expect('ok', fixed().code(LETTER(1)).code(END).done());
  expect('corrupt', new Bits().put(1, 1).put(3, 2).put(0, 30).done());
  for (const symbol of [286, 287]) expect('corrupt', fixed().code([0xc0 + symbol - 280, 8]).code(END).put(0, 30).done());
  for (const distance of [30, 31]) expect('corrupt', fixed().code(LETTER(0)).code([1, 7]).code([distance, 5]).code(END).put(0, 30).done());
});

test('distances: exactly to the start is fine, one further is not', () => {
  for (const n of [1, 2, 3, 4]) for (const further of [0, 1]) {
    const bits = fixed();
    for (let i = 0; i < n; i++) bits.code(LETTER(i));
    if (n + further > 4) continue; // distance 5 has an extra bit
    expect(further ? 'corrupt' : 'ok', bits.code([1, 7]).code([n + further - 1, 5]).code(END).put(0, 80).done());
  }
  const plain = r.bytes(32768), far = Buffer.concat([plain, plain, plain.subarray(0, 500), plain]);
  expect('ok', zlib.deflateRawSync(far, { level: 9, windowBits: 15 }));
});

/** One dynamic block with codes for the symbols in `litlens`, then `body`. */
function dynamic(litlens, distlens, body = () => {}) {
  const lens = Array(286).fill(0), bits = new Bits();
  for (const [symbol, length] of Object.entries(litlens)) lens[symbol] = length;
  body(bits, ...dynamicHeader(bits, 1, lens, distlens));
  return bits.put(0, 60).done();
}
const EIGHT = { 65: 3, 66: 3, 67: 3, 256: 3, 257: 3, 258: 3, 259: 3, 260: 3 };

test('dynamic blocks: the incomplete codes zlib allows, and those it does not', () => {
  const literals = (bits, lit) => bits.code(lit[65]).code(lit[66]).code(lit[256]);
  const match = (bits, lit, dist) => bits.code(lit[65]).code(lit[257]).code(dist[0]).code(lit[256]);
  expect('ok', dynamic(EIGHT, [1], match));                                       // one distance code of one bit
  expect('corrupt', dynamic(EIGHT, [1], (bits, lit) => bits.code(lit[65]).code(lit[257]).put(1, 1)));  // its unused half
  expect('ok', dynamic(EIGHT, [0], literals));                                    // no distance codes, not needed
  expect('corrupt', dynamic(EIGHT, [0], (bits, lit) => bits.code(lit[65]).code(lit[257])));            // needed
  expect('ok', dynamic(EIGHT, [1, 1], match));
  for (const bad of [[2], [1, 1, 1], [2, 2, 2], [1, 2]]) expect('corrupt', dynamic(EIGHT, bad, literals));
  expect('ok', dynamic({ 256: 1 }, [1, 1], (bits) => bits.put(0, 1)));            // nothing but the end code
  expect('corrupt', dynamic({ 256: 1 }, [1, 1], (bits) => bits.put(1, 1)));
  expect('corrupt', dynamic({ ...EIGHT, 256: 0 }, [1, 1]));                       // no end code
  expect('corrupt', dynamic({ ...EIGHT, 70: 3 }, [1, 1]));                        // too many codes
  expect('corrupt', dynamic({ ...EIGHT, 65: 0 }, [1, 1]));                        // too few
});

test('dynamic blocks: codes of every length up to 15 bits', () => {
  const chain = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [65 + i, i + 1]));
  expect('ok', dynamic({ ...chain, 256: 15, 257: 15 }, [1, 1], (bits, lit, dist) => {
    for (let n = 0; n < 60; n++) bits.code(lit[65 + (n % 14)]);
    bits.code(lit[257]).code(dist[1]).code(lit[256]);
  }));
  const distances = Array.from({ length: 16 }, (_, i) => Math.min(i + 1, 15));
  expect('ok', dynamic({ 65: 1, 256: 2, 257: 2 }, distances, (bits, lit, dist) => {
    for (let n = 0; n < 300; n++) bits.code(lit[65]);
    for (let d = 0; d < 16; d++) bits.code(lit[257]).code(dist[d]).put(0, d < 4 ? 0 : (d - 2) >> 1);
    bits.code(lit[256]);
  }));
});

test('dynamic blocks: counts, code-length codes and repeats', () => {
  /** A header with these code-length lengths, then `rest` as [value, bits] */
  const header = (nlit, ndist, lengths, ...rest) => {
    const bits = new Bits().put(1, 1).put(2, 2).put(nlit - 257, 5).put(ndist - 1, 5).put(15, 4);
    for (const symbol of ORDER) bits.put(lengths[symbol] ?? 0, 3);
    for (const [value, n] of rest) bits.put(value, n);
    return bits;
  };
  for (const [nlit, ndist] of [[287, 1], [288, 1], [257, 31], [257, 32], [287, 31], [288, 32]]) expect('corrupt', header(nlit, ndist, { 0: 1, 1: 1 }).put(0, 60).done(), 'raw', /too many length or distance codes/);
  expect('truncated', header(257, 1, {}).done());                   // no code at all: zlib reads on, and so do we,
  expect('corrupt', header(257, 1, {}).put(0, 300).done(), 'raw', /without an end code/); // until all 258 lengths turn out to be zero
  expect('corrupt', header(257, 1, { 0: 1 }).put(0, 300).done(), 'raw', /bad code-length code/);
  expect('corrupt', header(257, 1, { 0: 2, 1: 2, 2: 2 }).done(), 'raw', /bad code-length code/);
  expect('corrupt', header(257, 1, { 0: 1, 1: 1, 2: 1 }).done(), 'raw', /bad code-length code/);
  // Two codes of one bit: symbol 1 is 0, the repeat symbol is 1. 258 lengths are due.
  const times = (n, ...item) => Array(n).fill(item).flat(), one = [0, 1];
  const last = (value) => [[1, 1], [value, 2]], some = (value) => [[1, 1], [value, 3]], many = (value) => [[1, 1], [value, 7]];
  expect('corrupt', header(257, 1, { 1: 1, 16: 1 }, ...last(0)).put(0, 300).done(), 'raw', /bad repeat/);                             // nothing to repeat
  expect('corrupt', header(257, 1, { 1: 1, 16: 1 }, one, ...times(43, ...last(3))).put(0, 300).done(), 'raw', /bad repeat/);          // 1 + 43 * 6 = 259
  expect('corrupt', header(257, 1, { 1: 1, 17: 1 }, ...times(26, ...some(7))).put(0, 300).done(), 'raw', /bad repeat/);               // 26 * 10 = 260
  expect('corrupt', header(257, 1, { 1: 1, 18: 1 }, ...many(127), ...many(110)).put(0, 300).done(), 'raw', /bad repeat/);             // 138 + 121 = 259
  expect('corrupt', header(257, 1, { 1: 1, 18: 1 }, ...many(127), ...many(109)).put(0, 300).done(), 'raw', /without an end code/);             // 258, but no end code
  // A repeat of nothing, with everything else in order: no other rule catches it.
  const codes = { 0: 2, 1: 2, 16: 2, 18: 2 }, code = canonical(Array.from({ length: 19 }, (_, i) => codes[i] ?? 0));
  const lengths = (bits, ...items) => { for (const [symbol, value = 0, n = 0] of items) bits.code(code[symbol]).put(value, n); return bits; };
  expect('ok', lengths(header(257, 1, codes), [0], [0], [0], [18, 127, 7], [18, 104, 7], [1], [1]).put(0, 1).done());
  expect('corrupt', lengths(header(257, 1, codes), [16, 0, 2], [18, 127, 7], [18, 104, 7], [1], [1]).put(0, 1).done(), 'raw', /bad repeat/);
  // A code that is complete and lacks only the end: not even its literals come out.
  expect('corrupt', dynamic({ 65: 1, 66: 1 }, [1], (bits, lit) => { for (let i = 0; i < 5; i++) bits.code(lit[65]); }), 'raw', /without an end code/);
});

test('dynamic blocks: lengths that arrive a byte at a time, with every way to write them', () => {
  // The end of a header is where the decoder has to wait for bits it can't be sure are to come.
  const codes = canonical([1, 4, 4, 4, 4, 4, 4, ...Array(11).fill(0), 3]);
  for (let i = 0; i < 300; i++) {
    const distances = 1 + r(28), bits = new Bits().put(1, 1).put(2, 2).put(0, 5).put(distances, 5).put(15, 4);
    for (const symbol of ORDER) bits.put(codes[symbol]?.[1] ?? 0, 3);
    for (let left = 256; left;) {
      if (left < 11 || !r(3)) { bits.code(codes[0]); left--; continue; }
      const n = 11 + r(Math.min(128, left - 10));
      bits.code(codes[18]).put(n - 11, 7);
      left -= n;
    }
    bits.code(codes[1]);
    for (let d = 0; d < distances; d++) bits.code(codes[0]);
    expect('ok', bits.code(codes[1]).put(0, 1).done());
  }
});

test('every way to be corrupt has a name, the same for large and for tiny steps', () => {
  // With all of the input there the fast loop finds the mistake, with a byte at a time the careful path.
  const counts = (nlit, ndist) => new Bits().put(1, 1).put(2, 2).put(nlit - 257, 5).put(ndist - 1, 5).done();
  const lone = { 65: 1, 256: 2, 257: 2 }, header = (bytes) => Buffer.from(bytes, 'hex');
  const hello = { zlib: zlib.deflateSync('hello'), gzip: zlib.gzipSync('hello') }, flip = (data, back) => { const d = Buffer.from(data); d[d.length - back] ^= 1; return d; };
  const cases = [
    ['bad header', header('789d'), 'zlib'], ['bad header', header('1f8b0880'), 'gzip'], ['bad header', header('1f8c0800'), 'gzip'],
    ['bad block type', Buffer.from([7])],
    ['stored block length and its complement disagree', stored(new Bits(), 1, [1, 2, 3], 0).done()],
    ['too many length or distance codes', counts(287, 1)], ['too many length or distance codes', counts(257, 31)],
    ['bad code-length code', new Bits().put(1, 1).put(2, 2).put(0, 14).put(1, 3).done()],
    ['bad repeat of a code length', new Bits().put(1, 1).put(2, 2).put(0, 14).put(1, 3).put(1, 3).put(0, 6).put(0, 80).done()],
    ['block without an end code', dynamic({ 65: 1, 66: 1 }, [1])],
    ['bad literal/length code', dynamic({ 65: 1, 256: 1, 66: 1 }, [1])],
    ['bad distance code', dynamic(lone, [1, 1, 1])],
    ['bits that are no literal or length', dynamic({ 256: 1 }, [1], (bits) => bits.put(1, 1))], ['bits that are no literal or length', fixed().code([0xc6, 8]).done()],
    ['bits that are no distance', fixed().code(LETTER(0)).code([1, 7]).code([30, 5]).done()], ['bits that are no distance', dynamic(lone, [1], (bits, lit) => bits.code(lit[65]).code(lit[257]).put(1, 1))],
    ['distance reaches back before the start', fixed().code(LETTER(0)).code([1, 7]).code([1, 5]).done()],
    ['checksum does not match', flip(hello.zlib, 1), 'zlib'], ['checksum does not match', flip(hello.gzip, 5), 'gzip'], ['length does not match', flip(hello.gzip, 1), 'gzip'],
  ];
  for (const [reason, data, format = 'raw'] of cases) for (const size of [65536, 1]) {
    const padded = Buffer.concat([data, Buffer.alloc(400)]);
    inflater.reset();
    inflater.start(format);
    const all = () => { for (let at = 0; ;) if (inflater.step(size) === 'input') { assert(at < padded.length, reason); at += inflater.push(padded.subarray(at, at + size)); } };
    assert.throws(all, { code: 'CORRUPT', message: `the stream is corrupt: ${reason}` });
  }
});

test('zlib headers', () => {
  const body = zlib.deflateSync('hello').subarray(2);
  const headers = { '789c': 'ok', '7801': 'ok', '78da': 'ok', '081d': 'ok', '789d': 'corrupt', '799c': 'corrupt', '881c': 'corrupt' };
  for (const [header, outcome] of Object.entries(headers)) expect(outcome, Buffer.concat([Buffer.from(header, 'hex'), body]), 'zlib');
  // every method and window size there is a number for, with the check bits that go with it
  for (let first = 0; first < 256; first++) for (const flags of [0, 0x80]) expect((first & 0x8f) === 8 ? 'ok' : 'corrupt', Buffer.concat([Buffer.from([first, flags + (31 - (first * 256 + flags) % 31) % 31]), body]), 'zlib');
  expect('NEEDS_DICTIONARY', zlib.deflateSync('hello', { dictionary: Buffer.from('hell') }), 'zlib');
  for (const header of ['78bb', '78bb0102', '78bb010203']) expect('truncated', Buffer.from(header, 'hex'), 'zlib'); // inside the dictionary's id
  expect('NEEDS_DICTIONARY', Buffer.from('78bb01020304', 'hex'), 'zlib');
  expect('truncated', Buffer.alloc(0), 'zlib');
});

test('gzip headers and trailers', () => {
  const plain = Buffer.from('some text, some more text'), deflate = zlib.deflateRawSync(plain);
  const parts = { extra: r.bytes(300), name: Buffer.from('a name'), comment: Buffer.from('a comment'), headerCrc: true, text: true };
  for (let set = 0; set < 32; set++) {
    const some = Object.fromEntries(Object.entries(parts).filter((_, i) => set & (1 << i)));
    expect('ok', wrap.gzip(deflate, plain, some), 'gzip');
  }
  for (const extra of [Buffer.alloc(0), r.bytes(1), r.bytes(65535)]) expect('ok', wrap.gzip(deflate, plain, { extra }), 'gzip');
  const good = wrap.gzip(deflate, plain), withCrc = wrap.gzip(deflate, plain, { headerCrc: true });
  const flip = (data, at, bit) => { const d = Buffer.from(data); d[at] ^= bit; return d; };
  for (const [at, bit] of [[0, 1], [1, 1], [2, 1], [3, 32], [3, 64], [3, 128]]) expect('corrupt', flip(good, at, bit), 'gzip');
  for (const at of [4, 9, 10, 11]) expect('corrupt', flip(withCrc, at, 1), 'gzip');
  for (let back = 1; back <= 8; back++) expect('corrupt', flip(good, good.length - back, 1), 'gzip');
});

test('no bit of a checksum or a size is left unchecked', () => {
  const plain = Buffer.from('some text'), deflate = zlib.deflateRawSync(plain), gzip = wrap.gzip(deflate, plain, { headerCrc: true }), zlibbed = zlib.deflateSync(plain);
  const every = (data, format, from, to) => {
    for (let bit = from * 8; bit < to * 8; bit++) { const d = Buffer.from(data); d[bit >> 3] ^= 1 << (bit & 7); expect('corrupt', d, format); }
  };
  every(gzip, 'gzip', 4, 12); // what the header's CRC is of and nothing else looks at, and that CRC
  every(gzip, 'gzip', gzip.length - 8, gzip.length);
  every(zlibbed, 'zlib', zlibbed.length - 4, zlibbed.length);
  every(stored(new Bits(), 1, plain).done(), 'raw', 1, 5);
});

test('a stream cut off anywhere is truncated, whatever the format', () => {
  for (let i = 0; i < 24; i++) {
    const format = ['zlib', 'gzip', 'raw'][i % 3], data = compress(r, Buffer.concat([randomPlain(r, 900), r.bytes(30)]), format);
    for (let n = 0; n < data.length; n++) assert.equal(run(inflater, data.subarray(0, n), format).kind, 'truncated');
  }
});

test('large output: the window slides correctly at every distance', () => {
  const noise = r.bytes(40000), plain = Buffer.concat(Array.from({ length: 30 }, (_, i) => noise.subarray(r(5000), 9000 + 1000 * i)));
  for (const format of ['zlib', 'gzip', 'raw']) expect('ok', zlib[{ zlib: 'deflateSync', gzip: 'gzipSync', raw: 'deflateRawSync' }[format]](plain, { level: 9 }), format);
  expect('ok', zlib.deflateSync(Buffer.alloc(4e6)), 'zlib');
});

test('the largest distance reaches the oldest byte there is, after a slide too', () => {
  const FIXED = canonical([...Array(144).fill(8), ...Array(112).fill(9), ...Array(24).fill(7), ...Array(8).fill(8)]);
  const bits = stored(new Bits(), 0, r.bytes(32768)).put(1, 1).put(1, 2);
  for (let i = 0; i < 2000; i++) {
    bits.code(FIXED[285]).code([29, 5]).put(8191, 13);
    if (i % 7 === 0) bits.code(FIXED[r(256)]);
  }
  expect('ok', bits.code(END).done());
});

test('a zlib header that names too small a window does not matter', () => {
  const plain = r.bytes(30000), data = zlib.deflateSync(Buffer.concat([plain, plain]), { level: 9 });
  assert.equal(data[0], 0x78);
  for (let window = 0; window < 7; window++) {
    data[0] = window * 16 + 8;
    data[1] = 31 - (data[0] * 256) % 31;
    assert(Buffer.concat([plain, plain]).equals(inflateSync(data, 'zlib').output));
  }
});

test('the longest match there can be, 48 bits, at every bit offset', () => {
  // 14 one-of-a-kind lengths and then two of 15 bits, in both codes
  const lit = Array(286).fill(0), dist = Array(30).fill(0), noise = r.bytes(40000);
  for (let i = 0; i < 14; i++) lit[i] = dist[i] = i + 1;
  lit[256] = lit[284] = dist[28] = dist[29] = 15;
  const bits = stored(new Bits(), 0, noise), [literal, distance] = dynamicHeader(bits, 1, lit, dist);
  for (let i = 0; i < 3000; i++) {
    for (let n = r(18); n; n--) bits.code(literal[r(3) ? 0 : r(5)]);
    bits.code(literal[284]).put(r(31), 5).code(distance[28 + r(2)]).put(r(8000), 13);
  }
  expect('ok', bits.code(literal[256]).done());
});

test('after the longest distance all 12 bits that look up the next code are there', () => {
  // Most tokens are a length with a long code, the longest distance, and two literals that fill the index of a wide table. What comes before the length sets how many bits are left.
  const lit = Array(286).fill(0), dist = Array(30).fill(0), noise = r.bytes(40000);
  lit.fill(10, 0, 128); // an eighth of the code
  lit.splice(200, 16, 2, 2, 3, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 0);
  lit[256] = lit[257] = 15;
  for (let i = 0; i < 14; i++) dist[i] = i + 1;
  dist[28] = dist[29] = 15;
  const bits = stored(new Bits(), 0, noise), [literal, distance] = dynamicHeader(bits, 1, lit, dist);
  for (let i = 0; i < 6000; i++) {
    for (let n = r(3); n; n--) bits.code(literal[200 + r(10)]);
    bits.code(literal[257]).code(distance[28 + r(2)]).put(r(8000), 13).code(literal[200 + r(2)]).code(literal[r(128)]);
  }
  expect('ok', bits.code(literal[256]).done());
});

test('the most one round of the fast loop can write: three matches of 64 bytes and one of 258', () => {
  const source = fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'), c = constants(source), group = 3 * 64 + 258;
  const lit = Array(286).fill(0), dist = Array(10).fill(0);
  lit[256] = 1;
  lit[276] = lit[285] = 2;
  dist[8] = dist[9] = 1;
  const rounds = (bits, times) => {
    const [literal, distance] = dynamicHeader(bits, 1, lit, dist), back = () => bits.code(distance[8 + r(2)]).put(r(8), 3);
    for (let k = 0; k < times; k++) {
      for (let i = 0; i < 3; i++) { bits.code(literal[276]).put(5, 3); back(); }
      bits.code(literal[285]);
      back();
    }
    return bits.code(literal[256]).align().raw(Buffer.alloc(2100)).done(); // with that much input the matches get entries of their own at once, in the wider table
  };
  // up to the end of memory, from each place where the loop can find itself before it
  const near = c.WHIST + c.OUTCAP - c.FASTOUT - 5 * group, plain = r.bytes(near + group);
  const streams = Array.from({ length: group }, (_, pad) => rounds(stored(stored(new Bits(), 0, plain.subarray(0, 60000)), 0, plain.subarray(60000, near + pad)), 9));
  streams.forEach((data, pad) => { if (pad % 9) assert.equal(run(inflater, data, 'raw').kind, 'done'); else check(r, inflater, { data, format: 'raw' }); });
  // one of them needs all the room that is left for it
  const tight = new Inflater(new WebAssembly.Instance(new WebAssembly.Module(assemble(parse(expand(source.replace(/(@const FASTOUT +)516/, '$1511')))))).exports);
  assert.throws(() => { for (const data of streams) run(tight, data, 'raw'); }, WebAssembly.RuntimeError);
  // and up to the budget, which `run` watches
  const data = rounds(stored(new Bits(), 0, plain.subarray(0, 32)), 150);
  for (let budget = 258; budget < 900; budget++) assert.equal(run(inflater, data, 'raw', { budget: () => budget }).kind, 'done');
});

test('short distances repeat with the right period', () => {
  for (let period = 1; period <= 33; period++) {
    const unit = r.bytes(period);
    for (const n of [period + 3, 100, 258 + period, 1000]) expect('ok', zlib.deflateRawSync(Buffer.alloc(n, unit), { level: 9 }));
  }
});

test('canonical codes are those of RFC 1951', () => {
  // its own example, 3.2.2: ABCDEFGH with lengths 3, 3, 3, 3, 3, 2, 4, 4
  assert.deepEqual(canonical([3, 3, 3, 3, 3, 2, 4, 4]).map(([value]) => value), [2, 3, 4, 5, 6, 0, 14, 15]);
});
