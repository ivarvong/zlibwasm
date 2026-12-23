// How much work input can cause, counted in operations and in bytes moved, not
// in time: see tests/probes.js. A machine under load changes nothing here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { inflateSync } from '../lib/index.js';
import { behaviour } from './evolve.js';
import { counters, module, mostWork, probed } from './probes.js';
import { Bits, dynamicHeader, random } from './streams.js';

// ---- one step ---------------------------------------------------------------------

const lengths = (n, given) => Object.assign(Array(n).fill(0), given);
const several = (from, n, length) => Object.fromEntries(Array.from({ length: n }, (_, i) => [from + i, length]));
/** codes that take the most work to make into tables: every length, 256 literals of 15 bits, two distances of 15 bits */
const RARE = lengths(286, { ...several(0, 256, 15), 256: 1, 257: 2, 258: 3, 259: 4, 260: 5, 261: 6, 262: 7 });
const FAR = lengths(30, { 13: 15, 14: 15, ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => [29 - i, i + 1])) });
/** and codes that take the most to decode: literals of 12 bits, a match of 3 of 2 bits, a distance of 9 bits */
const LONG = lengths(286, { ...several(0, 251, 12), 251: 2, 252: 2, 253: 3, 254: 4, 256: 12, 257: 2, ...several(258, 4, 12) });
const NEAR = lengths(30, { 1: 9, 2: 9, ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [8 + i, i + 1])) });

/** `n` empty blocks that take long to prepare, and one that takes long to decode */
function hostile(n, size) {
  const bits = new Bits(), r = random(1);
  for (let i = 0; i < n; i++) { const [literal] = dynamicHeader(bits, 0, RARE, FAR); bits.code(literal[256]); }
  const [literal, distance] = dynamicHeader(bits, 0, LONG, NEAR);
  while (bits.length < size) { for (let i = 0; i < 4; i++) bits.code(literal[r(251)]); bits.code(literal[257]).code(distance[1]); }
  return bits.done();
}
const gzipHeader = (flags, ...parts) => Buffer.concat([Buffer.from([0x1f, 0x8b, 8, flags, 0, 0, 0, 0, 0, 3]), ...parts.map((part) => Buffer.from(part))]);
const tiny = (put) => (size) => { const bits = new Bits(); while (bits.length < size) put(bits); return bits.done(); };

const STREAMS = {
  'tables, then slow codes': (size, budget) => ({ data: hostile(Math.floor(budget / 1190), size) }),
  'slow codes': (size) => ({ data: hostile(0, size) }),
  'nothing but tables': (size) => ({ data: hostile(size / 180, size) }),
  'tables of the fixed code and others in turn': (size) => ({ data: tiny((bits) => { const [literal] = dynamicHeader(bits, 0, RARE, FAR); bits.code(literal[256]).put(0b010, 3).put(0, 7); })(size) }),
  'empty blocks, fixed code': (size) => ({ data: tiny((bits) => bits.put(0b010, 3).put(0, 7))(size) }),
  'empty blocks, stored': (size) => ({ data: tiny((bits) => bits.put(0, 3).align().put(0, 16).put(0xffff, 16))(size) }),
  'zeros': (size) => ({ data: zlib.deflateRawSync(Buffer.alloc(size * 100)) }),
  'zeros, byte by byte': (size) => ({ data: zlib.deflateRawSync(Buffer.alloc(size * 100)), piece: 1 }),
  'an extra field of 64 KiB': (size) => ({ format: 'gzip', data: gzipHeader(4, [255, 255], Buffer.alloc(size, 1)) }),
  'a name without end': (size) => ({ format: 'gzip', data: gzipHeader(8, Buffer.alloc(size, 1)) }),
};

test('a step does no more work than its budget allows, whatever the stream', () => {
  const subject = probed(), nearest = {};
  for (const make of Object.values(STREAMS)) for (const budget of [1, 16, 256, 1024, 4096, 65536]) {
    const { data, format = 'raw', piece = 0 } = make(budget + 1000, budget);
    // `behaviour` throws if a step does more than `mostWork`, and says how near they come
    behaviour(subject, { format: /** @type {'raw'} */ (format), data, cuts: [[piece, budget]], limit: -1, crc: true }, (what) => { if (what >= 3e5) nearest[budget] = Math.max(nearest[budget] ?? 0, what % 100); });
  }
  assert(nearest[65536] > 35, `the bound of ${mostWork(65536)} operations is far too high, or these streams are not hostile any more`);
});

// ---- the functions around it ----------------------------------------------------------

/** Runs `use` with a copy of the library that counts: the module's operations, and what JavaScript copies and searches in bytes. */
async function cost(use) {
  const library = await import('../lib/zlibwasm.js?counted'), { Instance } = WebAssembly, { set, slice, findIndex } = Uint8Array.prototype;
  let moved = 0, searched = 0;
  library.provide(() => module);
  WebAssembly.Instance = class extends Instance { constructor(module) { super(module); subjects.push(counters(this.exports)); } };
  Object.assign(Uint8Array.prototype, {
    set(from, at) { moved += from.length; set.call(this, from, at); },
    slice(...range) { const copy = slice.apply(this, range); moved += copy.length; return copy; },
    findIndex(test) { const i = findIndex.call(this, test); searched += i < 0 ? this.length : i + 1; return i; },
  });
  subjects.forEach((subject) => subject.clear());
  try { await use(library); } finally {
    WebAssembly.Instance = Instance;
    for (const name of ['set', 'slice', 'findIndex']) delete Uint8Array.prototype[name];
  }
  return subjects.reduce((sum, subject) => sum + subject.work(), 0) + moved / 16 + searched;
}
/** the instances that the copy of the library has made @type {ReturnType<typeof counters>[]} */
const subjects = [];

const piped = async ({ readable, writable }, data, size) => {
  const reading = (async () => { for await (const chunk of readable) void chunk; })(), writer = writable.getWriter();
  for (let at = 0; at < data.length; at += size) await writer.write(data.subarray(at, at + size));
  await Promise.all([writer.close(), reading]);
};
const r = random(1), empty = zlib.gzipSync(''), small = zlib.gzipSync('a'), noise = r.bytes(3e5), record = zlib.deflateSync('a record');
/** [n, what to do with n of something]: nobody may gain more than n-fold from it */
const LINEAR = {
  'gzip members with nothing in them': [1000, ({ gunzipSync }, n) => gunzipSync(Buffer.concat(Array(n).fill(empty)))],
  'gzip members of one byte, padded with another': [1000, ({ gunzipSync }, n) => gunzipSync(Buffer.concat(Array(n).fill([small, Buffer.alloc(1)]).flat()))],
  'zero padding': [50000, ({ gunzipSync }, n) => gunzipSync(Buffer.concat([small, Buffer.alloc(n)]))],
  'zero padding in single bytes': [300, ({ gunzipStream }, n) => piped(gunzipStream(), Buffer.concat([small, Buffer.alloc(n)]), 1)],
  'a file name in single bytes': [300, ({ gunzipStream }, n) => piped(gunzipStream(), Buffer.concat([gzipHeader(8, Buffer.alloc(n, 1), [0]), empty.subarray(10)]), 1)],
  'output that nobody announced': [1e6, ({ inflateSync }, n) => inflateSync(zlib.deflateSync(Buffer.alloc(n)), 'zlib')],
  'a wrong claim of the size': [1e6, ({ gunzipSync }, n) => gunzipSync(Buffer.concat([zlib.gzipSync(Buffer.alloc(n)), zlib.gzipSync(Buffer.alloc(n / 2))]))],
  'stored data': [6e4, ({ inflateSync }, n) => inflateSync(zlib.deflateSync(noise.subarray(0, n)), 'zlib')],
  'a stream in single bytes': [300, ({ inflateStream }, n) => piped(inflateStream('zlib'), zlib.deflateSync(noise.subarray(0, n)), 1)],
  'records with one Inflater': [1000, ({ Inflater }, n) => {
    const inflater = new Inflater(), data = Buffer.concat(Array(n).fill(record));
    for (let at = 0; at < data.length || inflater.unread.length;) {
      inflater.start('zlib');
      while (inflater.step() !== 'done') at += inflater.push(data.subarray(at));
    }
  }],
};

test('four times the input is four times the work, for all functions', async () => {
  for (const [name, [n, use]] of Object.entries(LINEAR)) {
    await cost((library) => use(library, n)); // which makes the instances
    const [one, four] = [await cost((library) => use(library, n)), await cost((library) => use(library, 4 * n))];
    assert(four < 4.4 * one + 10000, `${name}: ${one} operations for ${n}, ${four} for four times as many`);
  }
});

test('an expected size that no buffer can have is no reason to fail before the end', () => {
  const { Uint8Array: Real } = globalThis, plain = Buffer.alloc(200000, 'plain'), data = zlib.deflateSync(plain);
  let refused = 0;
  globalThis.Uint8Array = new Proxy(Real, { construct(target, args, to) {
    if (args[0] === plain.length && !refused++) throw new RangeError('Array buffer allocation failed');
    return Reflect.construct(target, args, to);
  } });
  try { assert(plain.equals(inflateSync(data, 'zlib', { expectedSize: plain.length }).output)); } finally { globalThis.Uint8Array = Real; }
  assert(refused);
});
