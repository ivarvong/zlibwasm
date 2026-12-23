// CRC-32 and Adler-32 at every length, alignment and seed where the vector code
// changes its path, against their definitions written out here: zlib's own
// code for them is as clever as ours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { adler32, crc32, crc32Combine } from '../lib/index.js';
import { constants } from '../tools/wat.js';
import { random } from './streams.js';

const wasm = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(new URL('../lib/inflate.wasm', import.meta.url)))).exports;
const c = constants(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'));
const memory = Buffer.from(wasm.memory.buffer), r = random(9);
const SIZE = 70000, DATA = { noise: Buffer.from(Uint32Array.from({ length: SIZE / 4 }, () => r(2 ** 32)).buffer), zeros: Buffer.alloc(SIZE), ones: Buffer.alloc(SIZE, 255) };

// ---- the definitions: the checksum of the first n bytes, for every n ------------
const crcs = (data, seed) => {
  const all = [seed];
  let crc = ~seed;
  for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = crc & 1 ? crc >>> 1 ^ 0xedb88320 : crc >>> 1; all.push(~crc >>> 0); }
  return all;
};
const adlers = (data, seed) => {
  const all = [seed];
  let a = seed & 0xffff, b = seed >>> 16;
  for (const byte of data) { a = (a + byte) % 65521; b = (b + a) % 65521; all.push(b * 65536 + a); }
  return all;
};
// The last ones are no Adler-32 of anything, but the most there can be: both halves above the modulus.
const SEEDS = { crc32: [0, 0xdeadbeef, 0xffffffff], adler32: [1, 0xfff0fff0, 0xffffffff] };
const KINDS = [['crc32', crcs], ['adler32', adlers]];

test('every length up to 3000 at every alignment', () => {
  for (const [kind, naive] of KINDS) for (let align = 0; align < 32; align++) {
    const seed = SEEDS[kind][align % 3], data = Object.values(DATA)[align % 7 < 5 ? 0 : align % 7 - 4], at = c.WB + 1000 + align, expected = naive(data.subarray(0, 3000), seed);
    data.copy(memory, at);
    for (let n = 1; n <= 3000; n++) if (wasm[kind](seed, at, n) >>> 0 !== expected[n]) assert.fail(`${kind} of ${n} bytes at ${align} mod 32, seed ${seed}`);
  }
});

test('around every border: the shortest folded data, chunks, blocks, a full input region', () => {
  const borders = [c.FMIN, c.FHIST + c.FCHUNK, 2 * c.FCHUNK, 5552, 2 * 5552, 32768, 61072, 65536], near = [...new Set(borders.flatMap((n) => Array.from({ length: 81 }, (_, i) => n - 40 + i)))].filter((n) => n < 65577);
  for (const [kind, naive] of KINDS) for (const data of Object.values(DATA)) for (const seed of SEEDS[kind]) {
    const expected = naive(data, seed);
    for (const n of near) {
      data.copy(memory, c.WLIMIT - n, 0, n); // up to the last byte of memory: a load past the end is a trap
      if (wasm[kind](seed, c.WLIMIT - n, n) >>> 0 !== expected[n]) assert.fail(`${kind} of ${n} bytes, seed ${seed}`);
    }
    for (const n of [0, 1, 65535, 65536, 65537, SIZE]) assert.equal({ crc32, adler32 }[kind](data.subarray(0, n), seed), expected[n]);
  }
});

test('in pieces, with no seed too large', () => {
  const data = Buffer.concat([DATA.noise, DATA.ones, DATA.noise]), whole = [crcs(data, 0).at(-1), adlers(data, 1).at(-1)];
  assert.deepEqual([crc32(data), adler32(data)], whole);
  for (let i = 0; i < 50; i++) {
    const cut = r(data.length + 1), [a, b] = [data.subarray(0, cut), data.subarray(cut)];
    assert.deepEqual([crc32(b, crc32(a)), adler32(b, adler32(a)), crc32Combine(crc32(a), crc32(b), b.length)], [...whole, whole[0]], `cut at ${cut}`);
  }
});

test('crc32Combine for any length up to 2^53 - 1, against powers of a matrix', () => {
  // The map from a CRC to that of the same data and one more zero byte, as the
  // images of the 32 bits; and that map done 2^k times.
  const shift = (crc) => { for (let i = 0; i < 8; i++) crc = crc & 1 ? crc >>> 1 ^ 0xedb88320 : crc >>> 1; return crc; };
  const apply = (map, crc) => map.reduce((sum, image, i) => crc >>> i & 1 ? sum ^ image : sum, 0), powers = [Array.from({ length: 32 }, (_, i) => shift(2 ** i | 0))];
  while (powers.length < 53) { const last = powers.at(-1); powers.push(last.map((image) => apply(last, image))); }
  const combine = (a, b, length) => { for (let k = 0n; k < 53n; k++) if (BigInt(length) >> k & 1n) a = apply(powers[k], a); return (a ^ b) >>> 0; };
  const lengths = [0, Number.MAX_SAFE_INTEGER];
  for (let k = 0; k <= 53; k++) for (const n of [2 ** k - 1, 2 ** k, 2 ** k + 1]) if (Number.isSafeInteger(n)) lengths.push(n);
  while (lengths.length < 400) lengths.push(r(2 ** 21) * 2 ** 32 + r(2 ** 32));
  for (const n of lengths) for (const [a, b] of [[r(2 ** 32), r(2 ** 32)], [0xffffffff, 0], [0, 0xffffffff]]) assert.equal(crc32Combine(a, b, n), combine(a, b, n), `length ${n}`);
  // and for real data
  for (let n = 0; n < 2000; n++) assert.equal(crc32Combine(crc32(DATA.noise.subarray(0, 100)), crc32(DATA.noise.subarray(100, 100 + n)), n), crc32(DATA.noise.subarray(0, 100 + n)));
});
