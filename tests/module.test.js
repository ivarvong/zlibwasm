// The WebAssembly module by itself, called without the JavaScript around it:
// its exports keep their contract with a host that does not, and its counters
// do not wrap at 4 GiB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { crc32Combine } from '../lib/index.js';
import { constants } from '../tools/wat.js';
import { random, randomCase, reference } from './streams.js';

const module = new WebAssembly.Module(fs.readFileSync(new URL('../lib/inflate.wasm', import.meta.url)));
const c = constants(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'));
const FORMATS = { zlib: c.ZLIB, gzip: c.GZIP, raw: c.RAW };

/** An instance, its memory and its result block, all of them raw. */
function fresh() {
  const { exports: wasm } = new WebAssembly.Instance(module), memory = Buffer.from(wasm.memory.buffer), result = new Uint32Array(wasm.memory.buffer, c.RES, 10);
  wasm.begin();
  const big = (i) => result[i] + result[i + 1] * 2 ** 32;
  return { wasm, memory, result, get consumed() { return big(4); }, get produced() { return big(6); } };
}
const adler = (data) => { let a = 1, b = 0; for (const byte of data) { a = (a + byte) % 65521; b = (b + a) % 65521; } return b * 65536 + a; };

test('what cannot be is refused, and changes nothing', () => {
  const { wasm, memory, result } = fresh(), before = () => Buffer.concat([memory.subarray(c.RES, c.RES + 40)]);
  assert.equal(wasm.step(65536), c.E_USAGE); // no stream yet
  const data = zlib.deflateSync('fine');
  for (const n of [c.IN_SIZE + 1, 2 ** 31, -1]) assert.equal(wasm.commit(n), c.E_USAGE);
  assert.equal(result[1], c.IN);
  memory.set(data, result[1]);
  assert.equal(wasm.commit(data.length), 0);
  const cursor = before();
  for (const n of [data.length + 1, 2 ** 31, -1]) assert.equal(wasm.skip(n), c.E_USAGE);
  assert.equal(wasm.commit(c.IN_SIZE - data.length + 1), c.E_USAGE);
  assert(before().equals(cursor));
  assert.equal(wasm.skip(0), 0);
  assert.equal(wasm.start(FORMATS.zlib, Infinity, 0, 0), 0);
  for (const format of [3, 20, 2 ** 31, -1]) assert.equal(wasm.start(format, Infinity, 0, 0), c.E_USAGE);
  assert.equal(wasm.step(65536), c.DONE);
  assert.equal(memory.toString('latin1', result[2], result[3]), 'fine');
});

test('any budget there is: one byte, all bits set, and 0, which is a large one', () => {
  const plain = Buffer.alloc(200000, 'any budget '), data = zlib.deflateSync(plain);
  for (const budget of [1, 2, 65536, 2 ** 28, 2 ** 31, -1, 0]) {
    const it = fresh(), { wasm, memory, result } = it, parts = [];
    memory.set(data, result[1]);
    wasm.commit(data.length);
    wasm.start(FORMATS.zlib, Infinity, 0, 0);
    let rc;
    do { rc = wasm.step(budget); parts.push(Buffer.from(memory.subarray(result[2], result[3]))); } while (rc === c.MORE);
    assert.equal(rc, c.DONE);
    assert(Buffer.concat(parts).equals(plain));
  }
});

test('limits of any size, on both sides of 2^28 and 2^32', () => {
  const data = zlib.deflateSync(Buffer.alloc(300000, 7));
  const outcome = (limit) => {
    const it = fresh(), { wasm, memory, result } = it;
    memory.set(data, result[1]);
    wasm.commit(data.length);
    wasm.start(FORMATS.zlib, limit, 0, 0);
    let rc;
    do rc = wasm.step(65536); while (rc === c.MORE);
    return [rc, it.produced];
  };
  for (const limit of [300000, 2 ** 28 - 1, 2 ** 28, 2 ** 28 + 1, 2 ** 31, 2 ** 32 - c.WLIMIT, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1, 2 ** 53, Infinity]) assert.deepEqual(outcome(limit), [c.DONE, 300000], String(limit));
  for (const limit of [0, 1, 299999]) assert.deepEqual(outcome(limit), [c.E_LIMIT, limit], String(limit));
});

test('an error stays, the cursor stays in the input region, and every number is right', () => {
  const r = random(8), it = fresh(), { wasm, memory, result } = it;
  for (let i = 0; i < 1500; i++) {
    const { data, format } = randomCase(r), seed = r(2) ? r(2 ** 31) : 0;
    if (data.length > 5000) continue;
    wasm.skip(result[1] - result[0]);
    wasm.start(FORMATS[format], Infinity, 1, seed);
    const parts = [], whole = r(2);
    let rc, at = 0;
    for (;;) {
      rc = wasm.step(whole ? 65536 : 1 + r(300));
      parts.push(Buffer.from(memory.subarray(result[2], result[3])));
      assert(result[0] >= c.IN && result[0] <= result[1] && result[1] <= c.IN_END, 'the cursor has left the input region');
      if (rc === c.MORE) continue;
      if (rc !== c.NEED || at === data.length) break;
      const n = Math.min(wasm.begin(), data.length - at, whole ? data.length : 1 + r(9));
      memory.set(data.subarray(at, at + n), result[1]);
      wasm.commit(n);
      at += n;
    }
    const output = Buffer.concat(parts);
    if (rc === c.NEED) continue;
    if (rc === c.DONE) {
      const expected = reference(format === 'gzip' ? data.subarray(0, it.consumed) : data, format); // else Node reads the next member too
      assert.deepEqual([it.consumed, it.produced], [expected.consumed, expected.output.length]);
      assert(output.equals(expected.output));
      assert.equal(result[8], zlib.crc32(data.subarray(0, it.consumed), seed));
      if (format !== 'raw') assert.equal(result[9], format === 'gzip' ? zlib.crc32(output) : adler(output));
    }
    // more steps, and even more input, change nothing
    const cursor = result[0];
    if (wasm.commit(1) === 0) assert.equal(wasm.step(100), rc);
    assert.equal(wasm.step(100), rc);
    assert.deepEqual([result[0], result[3] - result[2]], [cursor, 0]);
  }
});

test('memory grows when it is told to, and then the output stays where it is until the window has to move, and before that place for good', () => {
  const plain = random(5).bytes(700000), data = zlib.deflateRawSync(plain, { level: 0 });
  for (const pages of [1, 2, 5]) {
    const wasm = /** @type {any} */ (new WebAssembly.Instance(module).exports);
    assert.deepEqual([wasm.grow(c.MOST - 2), wasm.memory.buffer.byteLength, wasm.grow(pages)], [0, c.PAGES * 65536, 1]);
    const { buffer } = wasm.memory, memory = Buffer.from(buffer), result = new Uint32Array(buffer, c.RES, 10), cycle = buffer.byteLength - c.WHIST - c.OUTCAP, starts = [];
    assert.equal(buffer.byteLength, (3 + pages) * 65536);
    wasm.start(FORMATS.raw, Infinity, 0, 0);
    let at = 0, made = 0, rc, end = c.WB;
    do {
      const n = Math.min(wasm.begin(), data.length - at);
      memory.set(data.subarray(at, at + n), result[1]);
      wasm.commit(n);
      at += n;
      rc = wasm.step(65536);
      if (result[2] !== end) { assert(buffer.byteLength - end < c.SLIDE); assert.equal(result[2], cycle + c.WHIST); }
      starts.push(result[2]);
      end = result[3];
      assert(plain.subarray(made, made += result[3] - result[2]).equals(memory.subarray(result[2], result[3])));
    } while (rc !== c.DONE);
    assert(starts.filter((start) => start === cycle + c.WHIST).length > 2);
    assert(plain.subarray(0, cycle - c.WB).equals(memory.subarray(c.WB, cycle)));
  }
  const { grow, memory } = /** @type {any} */ (new WebAssembly.Instance(module).exports);
  assert.deepEqual([grow(c.MOST - c.PAGES), memory.buffer.byteLength, grow(1)], [1, 192 * 1024 + 2 ** 23, 0]);
});

test('counters, limits and the size in a gzip trailer beyond 4 GiB', () => {
  // The output: 256 times one unit of 16 MiB of zeros, which ends in a full flush, and a bit more.
  const unit = zlib.deflateRawSync(Buffer.alloc(2 ** 24), { finishFlush: zlib.constants.Z_FULL_FLUSH }), tail = zlib.deflateRawSync(Buffer.alloc(12345));
  const size = 2 ** 32 + 12345, trailer = Buffer.alloc(8);
  const power = (crc, times) => { for (let i = 0; i < times; i++) crc = zlib.crc32(zeros, crc); return crc; }, zeros = Buffer.alloc(2 ** 24);
  const most = power(0, 256);
  assert.equal(crc32Combine(zlib.crc32('x'), most, 2 ** 32), power(zlib.crc32('x'), 256));
  trailer.writeUInt32LE(zlib.crc32(Buffer.alloc(12345), most), 0);
  trailer.writeUInt32LE(12345, 4);
  const run = (format, chunks, limit) => {
    const it = fresh(), { wasm, memory, result } = it;
    wasm.start(FORMATS[format], limit, 0, 0);
    for (const chunk of chunks) for (let at = 0; at < chunk.length;) {
      const n = Math.min(wasm.begin(), chunk.length - at);
      chunk.copy(memory, result[1], at, at + n);
      wasm.commit(n);
      at += n;
      let rc;
      do rc = wasm.step(65536); while (rc === c.MORE);
      if (rc !== c.NEED) return [rc, it.consumed, it.produced];
    }
  };
  const deflate = [...Array(256).fill(unit), tail], header = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]);
  assert.deepEqual(run('gzip', [header, ...deflate, trailer], size), [c.DONE, 18 + 256 * unit.length + tail.length, size]);
  const [rc, , produced] = run('raw', deflate, size - 1);
  assert.deepEqual([rc, produced], [c.E_LIMIT, size - 1]);
});

test('input beyond 4 GiB', () => {
  // full stored blocks; the budget of a step ends inside of them
  const block = Buffer.alloc(65540, 9), it = fresh(), { wasm, memory, result } = it, blocks = 65540;
  block.set([0, 0xff, 0xff, 0, 0]);
  wasm.start(FORMATS.raw, Infinity, 0, 0);
  for (let i = 0; i < blocks; i++) for (let at = 0; at < block.length;) {
    const n = Math.min(wasm.begin(), block.length - at);
    block.copy(memory, result[1], at, at + n);
    wasm.commit(n);
    at += n;
    while (wasm.step(65536) === c.MORE);
  }
  assert.deepEqual([it.consumed, it.produced], [blocks * 65540, blocks * 65535]);
});
