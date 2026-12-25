// What the speed of the decoder rests on: tables with a second level, entries
// with two literals, and checksums that work on many bytes at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { InflateError, Inflater, adler32, crc32 } from '../lib/index.js';
import { constants } from '../tools/wat.js';
import { boundsChecked } from './bounds.js';
import { check } from './check.js';
import { enough } from './enough.js';
import { read } from './evolve.js';
import { Bits, dynamicHeader, random } from './streams.js';

const r = random(9), c = constants(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'));
const literals = enough(286, c.LROOT), distances = enough(30, c.DROOT);

test('the regions do not overlap, and the tables hold the largest code there is', () => {
  const regions = [['RES', 40], ['COUNT', 32], ['OFFS', 32], ['ORDER', 19], ['CSYM', 4 * 19], ['LSYM', 4 * 288], ['DSYM', 4 * 32], ['DBASE', 8 * 32], ['LBASE', 8 * 32], ['DSORTED', 2 * 32], ['NEAR', 17], ['CRC', 8192], ['PERM', 256], ['CLENS', 19 + 7], ['STEP', 16], ['SORTED', 2 * 288],
    ['CODES', 4 << 7], ['LTAB', 4 * (c.LFIRST + literals.size - (1 << c.LROOT))], ['DTAB', 4 * distances.size], ['FLTAB', 4 << 9], ['FDTAB', 4 << c.DROOT], ['SECOND', 4 << 10], ['REST', 4 << c.DROOT], ['LENS', 316 + 15], ['IN', c.IN_SIZE], ['WB', c.WHIST + c.OUTCAP]];
  regions.forEach(([name, size], i) => assert(c[name] + size <= (regions[i + 1] ? c[regions[i + 1][0]] : c.WLIMIT), name));
  assert.equal(c.LFIRST, 1 << c.LWIDE);
  assert(c.FOLD >= c.SECOND && c.FOLD + c.FHIST + c.FCHUNK <= c.LENS); // this one shares its place with SECOND and REST
  assert(c.FHIST + 2 * c.FTAIL + 16 <= c.FHIST + c.FCHUNK);
  // the search agrees with what is known for zlib's own tables
  assert.equal(enough(30, 6).size, 592);
});

test('the codes that need the largest tables decode', () => {
  const { inflater: checked } = boundsChecked(), shipped = new Inflater();
  const lengths = ({ code }, symbols) => { const list = r.sample([...code.flatMap((n, i) => Array(n).fill(i + 1)), ...Array(symbols - code.reduce((a, b) => a + b)).fill(0)], symbols); return list; };
  for (let i = 0; i < 20; i++) {
    const bits = new Bits(), [literal, distance] = dynamicHeader(bits, 1, lengths(literals, 286), lengths(distances, 30));
    const lone = [...Array(256).keys()].filter((s) => literal[s]), pairs = [...Array(30).keys()].filter((s) => distance[s]);
    let made = 0;
    for (let n = 0; n < 6000; n++) {
      const length = 257 + r(29), d = r.pick(pairs.slice(0, 24)), extra = d < 4 ? 0 : (d - 2) >> 1; // distances below 8 KiB
      if (made < 8192 || r(3) || !literal[length]) { bits.code(literal[r.pick(lone)]); made++; continue; }
      bits.code(literal[length]).put(0, length < 265 || length === 285 ? 0 : (length - 261) >> 2).code(distance[d]).put(r(1 << extra), extra);
    }
    const data = bits.code(literal[256]).done();
    check(r, shipped, { data, format: 'raw' });
    if (i < 3) check(r, checked, { data, format: 'raw' });
  }
});

test('a table of the wide kind has no entry for a code that is none, which $fastw and $fastl do not ask about', () => {
  const { wasm: exports, inflater } = boundsChecked(), entries = new Uint32Array(inflater.memory.buffer, c.LTAB, c.LFIRST);
  let wide = 0;
  // the corpus has gaps in codes, fixed blocks behind wide tables, and breaks at every place
  for (const { data, format } of read(fs.readFileSync(new URL('corpus.txt', import.meta.url), 'utf8'))) for (const budget of [1, 100, 3000]) {
    inflater.reset();
    inflater.start(format);
    inflater.push(data);
    try { while (inflater.step(budget) === 'more') if (exports.st.value === c.ST_SYMBOL && exports.lmask.value === c.LFIRST - 1) { wide++; assert(entries.every((e) => e < c.INVALID)); } } catch (error) { if (!(error instanceof InflateError)) throw error; }
  }
  assert(wide > 20, `${wide}`);
});

test('two literals in one entry: dense blocks, cut anywhere', () => {
  const { inflater: checked } = boundsChecked(), shipped = new Inflater();
  for (let i = 0; i < 30; i++) {
    const kinds = r.pick([2, 3, 4, 9, 30]), plain = Buffer.from(Array.from({ length: 3000 + r(40000) }, () => Math.min(r(kinds), r(kinds)) * 7));
    const data = zlib.deflateSync(plain, { strategy: zlib.constants.Z_HUFFMAN_ONLY });
    assert.equal(check(r, shipped, { data, format: 'zlib' }).kind, 'done');
    if (i < 6) check(r, checked, { data, format: 'zlib' });
  }
  // Four equally likely letters have codes of 2 and 3 bits, and still get pairs, also if the input comes in small pieces.
  const data = zlib.deflateSync(Buffer.from(Array.from({ length: 20000 }, () => r(4))), { strategy: zlib.constants.Z_HUFFMAN_ONLY });
  const fresh = new Inflater(); // its table holds nothing from before
  fresh.start('zlib');
  for (let at = 0; at < 2500; at += 100) { fresh.push(data.subarray(at, at + 100)); fresh.step(); }
  const table = new Uint32Array(fresh.memory.buffer, c.LTAB, 1 << c.LROOT);
  assert(table.filter((e) => e & c.LITERAL && e >>> 24 === 2).length > 1000);
});

test('the numbers that the checksums rest on', () => {
  // The polynomial in the source is a multiple of the CRC's: every x^n in it, mod P, adds up to nothing. (Highest bit x^31.)
  const source = fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'), terms = [.../ (x\^2400[x^+\d ]+) \+ 1 is a multiple/.exec(source)[1].matchAll(/\d+/g)].map(Number);
  const mod = (n) => { let p = 1; while (n--) p = (p & 2 ** 31 ? (p << 1) ^ 0x04c11db7 : p << 1) >>> 0; return p; };
  assert.equal([...terms, 0].reduce((sum, n) => (sum ^ mod(n)) >>> 0, 0), 0);
  // A byte goes as far as its term is below the highest one: these are the loads of the fold.
  const offsets = [...source.matchAll(/v128\.load offset=FOLD\+(\d+) align=1/g)].map(([, n]) => Number(n)), expected = [...terms.slice(1), 0].map((n) => c.FHIST - (terms[0] - n) / 8);
  assert.deepEqual(offsets, [expected, expected.map((n) => n + 16), expected].flat());
  const largest = (n) => 255 * n * (n + 1) / 2 + (n + 1) * 65520;
  assert(largest(5552) < 2 ** 32 && largest(5553) >= 2 ** 32);
});

test('checksums of any length, where they change their method too', () => {
  const slow = (data, a = 1, b = 0) => { for (const byte of data) { a = (a + byte) % 65521; b = (b + a) % 65521; } return b * 65536 + a; };
  const near = (n) => Array.from({ length: 40 }, (_, i) => n - 20 + i);
  const lengths = [...Array(80).keys(), ...near(c.FMIN), ...near(c.FMIN + c.FHIST), ...near(c.FHIST + c.FCHUNK), ...near(c.FHIST + 2 * c.FCHUNK), ...near(5504), ...near(65536)];
  for (const data of [r.bytes(70000), Buffer.alloc(70000, 255), Buffer.alloc(70000)]) for (const n of lengths) {
    const part = data.subarray(n % 7, n % 7 + n), seed = r(2 ** 32);
    assert.equal(crc32(part, seed), zlib.crc32(part, seed), `crc32 of ${n}`);
    assert.equal(adler32(part), slow(part), `adler32 of ${n}`);
    assert.equal(adler32(part, 0xfff0fff0), slow(part, 65520, 65520), `adler32 of ${n}`); // with 255s these are the largest sums there can be
  }
});
