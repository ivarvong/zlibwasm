// The functions that take a whole buffer share inflaters and blocks of memory, and hand out memory that nobody has cleaned.
// Here all of that is full of other people's bytes, and calls break off wherever they can. Nobody may see any of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { constants } from '../tools/wat.js';
import { random } from './streams.js';

const given = /** @type {any} */ (globalThis), Real = Uint8Array, wasm = new WebAssembly.Module(fs.readFileSync(new URL('../lib/inflate.wasm', import.meta.url)));
const typed = Object.getPrototypeOf(Uint8Array.prototype), full = () => new RangeError('Maximum call stack size exceeded');

/**
 * A library of its own, where every operation that an engine may refuse for want of stack or memory first asks `world.at`.
 * New memory is full of 0xee, and `soil` fills what is kept with 0xdd.
 */
async function world(name = '') {
  const it = { count: 0, fails: -1, where: '', armed: false, after: false, done: /** @type {string[]} */ ([]), kept: /** @type {any} */ (undefined), memories: /** @type {any[]} */ ([]), used: new Set() };
  /** @param {string} what @param {() => any} run */
  const at = (what, run) => {
    if (!it.armed) return run();
    const fails = it.count++ === it.fails;
    it.done[it.count - 1] = what; // `push` is watched too
    if (fails) it.where = what;
    if (fails && !it.after) throw full();
    const result = run();
    if (fails) throw full();
    return result;
  };
  const library = await import(`../lib/zlibwasm.js?leftovers${name}`);
  library.provide(() => wasm);
  const { WeakRef: Ref, Buffer: { allocUnsafeSlow } } = given, { Instance } = WebAssembly, owners = [[typed, 'set'], [typed, 'subarray'], [typed, 'slice'], [Buffer.prototype, 'subarray'], [Array.prototype, 'push'], [Array.prototype, 'pop']];
  const own = owners.map(([owner, key]) => Object.getOwnPropertyDescriptor(owner, key));
  const replaced = {
    WeakRef: class { constructor(/** @type {any} */ target) { return at('new WeakRef', () => { it.kept = target; return this; }); } deref() { return at('deref', () => it.kept); } },
    // Bun does not ask for the Proxy, so there only what it fills is new
    Uint8Array: new Proxy(Real, { construct: (target, args, self) => at(`new Uint8Array(${typeof args[0]})`, () => Reflect.construct(target, args, self)) }),
  };
  const Watched = /** @type {any} */ (class {
    constructor(/** @type {any[]} */ ...args) {
      const { exports } = at('new Instance', () => Reflect.construct(Instance, args));
      it.memories.push(exports.memory);
      it.used.add(exports.memory);
      this.exports = Object.fromEntries(Object.entries(exports).map(([name, value]) => [name, typeof value === 'function' ? (/** @type {any[]} */ ...args) => { it.used.add(exports.memory); return at(name, () => value(...args)); } : value]));
    }
  });
  const arm = () => {
    it.count = 0;
    it.done = [];
    Object.assign(given, replaced);
    Buffer.allocUnsafeSlow = (size) => at('allocUnsafeSlow', () => Buffer.from(new ArrayBuffer(size)).fill(0xee));
    owners.forEach(([owner, key], i) => { const real = own[i]?.value; Object.defineProperty(owner, key, { ...own[i], value(/** @type {any[]} */ ...args) { return at(key, () => Reflect.apply(real, this, args)); } }); });
    WebAssembly.Instance = Watched;
    it.armed = true;
  };
  const disarm = () => {
    it.armed = false;
    owners.forEach(([owner, key], i) => { if (own[i]) Object.defineProperty(owner, key, own[i]); else delete owner[key]; });
    Buffer.allocUnsafeSlow = allocUnsafeSlow;
    WebAssembly.Instance = Instance;
    given.WeakRef = Ref;
    given.Uint8Array = Real;
  };
  return {
    library, it,
    /** What `call` returns or throws, if the operation number `fails` breaks off, before or after it was done. @param {() => any} call */
    run(call, fails = -1, after = false) {
      Object.assign(it, { fails, after, where: '' });
      arm();
      try { return { result: call() }; } catch (error) { return { error }; } finally { disarm(); }
    },
    soil() {
      for (const block of it.kept ?? []) block?.fill(0xdd);
      for (const { buffer } of it.used) new Real(buffer).fill(0xdd, WB); // window and output; the others are full of it since the last time
      it.used.clear();
    },
  };
}

const { WB, MOST } = constants(fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8'));
const { library, it, run, soil } = await world(), r = random(77), SIZES = [0, 1, 300, 56 * 1024 - 1, 65535, 65536, 65537, 131072, 200000, 2 ** 20 + 1];
/** What is in it says whose it is: half of all bytes belong to one side, and half to the other. */
const text = (/** @type {number} */ size, /** @type {number} */ side) => Buffer.alloc(size, r.bytes(1 + r(5000)).map((byte) => (byte & 0x5f) | side));
const claim = (/** @type {Buffer} */ file, /** @type {number} */ size) => { file = Buffer.from(file); file.writeUInt32LE(size, file.length - 4); return file; };

/** Calls of every kind, sound and not, and what must come of them: bytes, a number, or the code of an error. */
function calls(/** @type {number} */ size, /** @type {number} */ side) {
  const { inflateSync, gunzipSync, crc32, adler32 } = library, plain = text(size, side), options = { level: r.pick([0, 1, 6, 9]), strategy: r.pick([0, 0, zlib.constants.Z_FIXED]) };
  const data = zlib.deflateSync(plain, options), raw = zlib.deflateRawSync(plain, options), file = zlib.gzipSync(plain, options), behind = Buffer.concat([data, text(20000, side)]), twice = Buffer.concat([plain, plain]);
  const bad = Buffer.from(data), at = data.length - 1 - r(Math.min(4, data.length)), shared = new Uint8Array(new SharedArrayBuffer(data.length));
  bad[at] ^= 1;
  shared.set(data);
  const flate = (/** @type {any} */ input, /** @type {any} */ options = {}, format = 'zlib') => () => inflateSync(input, format, options).output;
  return /** @type {[string, () => any, any][]} */ ([
    ['plain', flate(data), plain], ['raw', flate(raw, {}, 'raw'), plain], ['a Uint8Array', flate(new Real(data)), plain], ['shared', flate(shared), plain],
    ['followed', flate(behind), plain], ['offset', flate(Buffer.concat([behind, data]), { offset: behind.length, maxOutput: size }), plain],
    ['sized', flate(data, { expectedSize: size }), plain], ['sized, and followed', flate(behind, { expectedSize: size }), plain],
    ['too small a size', flate(data, { expectedSize: Math.max(size - 1, 0) }), size ? 'SIZE_MISMATCH' : plain], ['too large a size', flate(data, { expectedSize: size + 1 }), 'SIZE_MISMATCH'],
    ['a limit', flate(data, { maxOutput: Math.max(size - 1, 0) }), size ? 'OUTPUT_LIMIT' : plain], ['cut', flate(data.subarray(0, -1 - r(3))), 'TRUNCATED'], ['turned', flate(bad), 'CORRUPT'],
    ['a file', () => gunzipSync(file), plain], ['two members', () => gunzipSync(Buffer.concat([file, file])), twice], ['padded', () => gunzipSync(Buffer.concat([file, Buffer.alloc(9), file, Buffer.alloc(5)])), twice],
    ['a large one, and one of a byte', () => gunzipSync(Buffer.concat([file, zlib.gzipSync(Buffer.of(side))])), Buffer.concat([plain, Buffer.of(side)])],
    ...[0, size - 1, size + 1, 2 * size, 2 ** 25].filter((n) => n >= 0 && n !== size).map((n) => /** @type {any} */ ([`a claim of ${n}`, () => gunzipSync(claim(file, n)), 'CORRUPT'])),
    ['junk behind', () => gunzipSync(Buffer.concat([file, Buffer.from('junk')])), 'TRAILING_DATA'], ['crc32', () => crc32(data), zlib.crc32(data)], ['adler32', () => adler32(plain), data.readUInt32BE(data.length - 4)],
  ]);
}

/** @param {{ result?: any, error?: any }} got @param {any} expected @param {string} what */
function check({ result, error }, expected, what) {
  if (typeof expected === 'string') return assert.equal(error?.code, expected, what);
  if (error) throw new Error(what, { cause: error });
  if (typeof expected === 'number') return assert.equal(result, expected, what);
  assert(expected.equals(result), `${what}: the bytes differ, the first at ${expected.findIndex((/** @type {number} */ byte, /** @type {number} */ i) => byte !== result[i])}`);
  assert(result.constructor === Real && result.byteOffset === 0 && result.buffer.byteLength === expected.length, `${what}: not an array of its own`);
}

test('no call shows anything of another, or of memory as it was, whatever the sizes and claims', async () => {
  const held = /** @type {[any, Buffer, string][]} */ ([]);
  for (const size of [...SIZES, ...SIZES]) for (const [name, call, expected] of calls(size, held.length % 2 && 0x80)) {
    soil();
    const got = run(call);
    check(got, expected, `${name}, ${size} bytes`);
    if (Buffer.isBuffer(expected)) held.push([got.result, expected, `${name}, ${size} bytes, some calls later`]);
  }
  soil();
  for (const [result, expected, what] of held) check({ result }, expected, what);
  assert.equal(new Set(held.map(([{ buffer }]) => buffer)).size, held.length);
});

const seen = new Set(), line = zlib.deflateSync(Buffer.alloc(200000, 'a line, ')), grown = () => library.inflateSync(line, 'zlib');
let broken = 0;
// in parts, because Bun gives a test five seconds
for (const [size, parts] of [[300, 6], [200000, 12]]) for (let part = 0; part < parts; part++) test(`a call that breaks off, wherever it may, leaves nothing for the next: ${size} bytes, part ${part}`, () => {
  const next = [300, 300, 70000, 70000].flatMap((size) => calls(size, 0));
  for (const [name, call, wanted] of calls(size, 0x80).filter((_, i) => i % parts === part)) {
    run(grown); // the instance with more memory is there: without it a call does more, and is broken off as well
    run(call);
    run(call); // now nothing is made that is not made each time
    const { count, done } = it, all = Math.min(count, 40), last = [...new Map(done.map((what, i) => [what, i])).values()]; // of each kind
    for (const after of [false, true]) for (let i = 0; i < all + last.length; i++) {
      // the first ones and the last ones, and some of those between
      const fails = i >= all ? last[i - all] : count === all || i < 24 ? i : i < 34 ? count - 1 - (i - 24) : r(count);
      soil();
      if (r(8) === 0) it.kept = undefined;
      const got = run(call, fails, after), broke = `${name}, broken off ${after ? 'after' : 'at'} ${it.where} (${fails})`;
      assert(it.where, `${name}: ${fails} of ${count}`);
      seen.add(it.where);
      broken++;
      if (!(got.error instanceof RangeError)) check(got, wanted, broke); // no room for what a claim says: then it goes on without
      for (let j = 0; j < 5; j++) { const [then, other, expected] = r.pick(next); check(run(other), expected, `${then}, after ${broke}`); }
    }
  }
});

test('and it did so in every kind of operation', () => {
  assert(broken > 1000);
  for (const place of ['set', 'subarray', 'slice', 'push', 'pop', 'allocUnsafeSlow', 'deref', 'begin', 'commit', 'skip', 'start', 'step', 'crc32', 'adler32']) assert(seen.has(place), place);
});

test('a call that breaks off while the memory grows leaves an inflater that is whole, or none', async () => {
  const plain = text(3e6, 0x80), data = zlib.deflateSync(plain, { level: 0 }), other = text(3e6, 0), next = zlib.deflateSync(other, { level: 0 });
  const first = await world('?'), { count } = (first.run(() => first.library.inflateSync(data, 'zlib')), first.it), { done } = first.it;
  const places = done.flatMap((/** @type {string} */ what, /** @type {number} */ i) => (what === 'grow' ? [i, i + 1, i + 2, i + 3] : [])).filter((/** @type {number} */ i) => i < count);
  assert(places.length >= 12, done.join());
  for (const i of places) for (const after of [false, true]) {
    const { library, run, soil, it } = await world(`${i}${after}`), { error } = run(() => library.inflateSync(data, 'zlib'), i, after);
    assert(error instanceof RangeError, `${it.where}`);
    for (const [input, expected] of [[next, other], [data, plain], [next, other]]) { soil(); check(run(() => library.inflateSync(input, 'zlib').output), expected, `after ${it.where} (${i})`); }
  }
});

test('nor does memory grow for more than the limit allows', async () => {
  const { library, it, run } = await world('limits'), data = zlib.deflateSync(text(3e6, 0), { level: 0 }), most = () => Math.max(...it.memories.map(({ buffer }) => buffer.byteLength)), mebibyte = 2 ** 20;
  check(run(() => library.inflateSync(data, 'zlib', { maxOutput: 100000 })), 'OUTPUT_LIMIT', 'a limit within the first 192 KiB and what they grow by');
  assert(most() <= 192 * 1024 + mebibyte, `${most()}`);
  run(() => library.inflateSync(data, 'zlib', { maxOutput: 2.5 * mebibyte }));
  assert.equal(most(), 192 * 1024 + 3 * mebibyte);
});

test('memory grows for output of unknown size however small the input is, and only for that', async () => {
  const { library, it, run } = await world('small'), plain = Buffer.alloc(300000, 'a line that comes again and again, '), data = zlib.deflateSync(plain), most = () => Math.max(...it.memories.map(({ buffer }) => buffer.byteLength));
  assert(data.length < 2000);
  check(run(() => library.inflateSync(data, 'zlib', { expectedSize: plain.length }).output), plain, 'with the size');
  check(run(() => library.gunzipSync(zlib.gzipSync(plain))), plain, 'gzip');
  check(run(() => library.inflateSync(zlib.deflateSync(plain.subarray(0, 20000)), 'zlib').output), plain.subarray(0, 20000), 'a small one');
  assert.equal(most(), 192 * 1024);
  check(run(() => library.inflateSync(data, 'zlib').output), plain, 'without');
  assert.equal(most(), 192 * 1024 + 2 ** 20);
});

test('where the memory may not grow, or not as far, the output is the same', async () => {
  const { Instance } = WebAssembly, plain = text(MOST * 65536 + 7, 0), data = zlib.deflateSync(plain), short = zlib.deflateSync(plain.subarray(0, 3e6), { level: 0 });
  for (const times of [0, 1, 3, 7]) {
    const { library } = await world(`refused${times}`);
    let left = times;
    WebAssembly.Instance = /** @type {any} */ (class { constructor(/** @type {any[]} */ ...args) { const { exports } = Reflect.construct(Instance, args); this.exports = { ...exports, grow: (/** @type {number} */ pages) => (left-- > 0 ? exports.grow(pages) : 0) }; } });
    try {
      for (const [input, expected] of /** @type {[Buffer, Buffer][]} */ ([[data, plain], [short, plain.subarray(0, 3e6)], [data, plain]])) assert(expected.equals(library.inflateSync(input, 'zlib').output), `after ${times}`);
    } finally { WebAssembly.Instance = Instance; }
  }
});

test('nor does output that is larger than what the memory of the module grows to', () => {
  const size = MOST * 65536 + 5;
  for (const side of [0x80, 0, 0x80, 0]) for (const [name, call, expected] of calls(size, side).filter(([name]) => /^(plain|followed|offset|a limit|cut|turned|two members)$/.test(name))) {
    soil();
    check(run(call), expected, name);
  }
  assert(it.memories.some(({ buffer }) => buffer.byteLength === MOST * 65536));
});

test('a view that lies about its length gets nothing but its own bytes', () => {
  // 4,000 bytes stored, but none of them are there: what is behind the header in the inflater is what was there before
  const header = [1, 0xa0, 0x0f, 0x5f, 0xf0], secret = zlib.deflateSync(text(60000, 0x80), { level: 0 }), lying = (/** @type {Uint8Array} */ view) => Object.defineProperty(view, 'length', { value: 4005 });
  const { Inflater, crc32, gunzipSync, inflateSync } = library;
  for (const view of [new Real(header), Buffer.from(header)]) {
    run(() => inflateSync(secret, 'zlib'));
    check(run(() => inflateSync(lying(view), 'raw')), 'TRUNCATED', 'inflateSync');
  }
  const member = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0]), Buffer.from(header)]), inflater = new Inflater();
  run(() => inflateSync(secret, 'zlib'));
  check(run(() => gunzipSync(Object.defineProperty(new Real(member), 'length', { value: member.length + 4008 }))), 'TRUNCATED', 'gunzipSync');
  assert.equal(inflater.push(lying(new Real(header))), 5);
  assert.equal(inflater.unread.length, 5);
  for (const view of [new Real(header), Buffer.from(header)]) check(run(() => crc32(lying(view))), zlib.crc32(Buffer.from(header)), 'crc32'); // and does not wait for the rest for ever
});

test('a trailer that changes after it was read is an error or none, but no wrong bytes', () => {
  const plain = Buffer.alloc(17 * 2 ** 20, 'ab'), file = zlib.gzipSync(plain), view = new Real(claim(file, plain.length + 9)), { subarray } = view;
  Object.defineProperty(view, 'subarray', { value(/** @type {number[]} */ ...args) { this.set(file.subarray(-4), file.length - 4); return subarray.apply(this, args); } });
  const { result } = run(() => library.gunzipSync(view));
  assert(Buffer.compare(result, plain) === 0);
});

test('a call from inside another one has blocks of its own', () => {
  const { gunzipSync, inflateSync } = library, inner = text(300000, 0x80), outer = text(300000, 0), hidden = zlib.deflateSync(inner), data = zlib.deflateSync(outer, { level: 0 }), file = zlib.gzipSync(outer, { level: 0 });
  for (const [plain, call] of /** @type {[Buffer, (view: Uint8Array) => any][]} */ ([[data, (view) => inflateSync(view, 'zlib').output], [claim(file, 0), gunzipSync], [Buffer.concat([file, file]), gunzipSync]])) for (let when = 1, all = 2; when <= all; when++) {
    const view = new Real(plain);
    let calls = 0, within;
    // `subarray` asks for this
    Object.defineProperty(view, 'constructor', { value: { [Symbol.species]: function (/** @type {[any, number, number]} */ ...args) { if (++calls === when) within = inflateSync(hidden, 'zlib').output; return new Real(...args); } } });
    const { result, error } = run(() => call(view));
    all = calls;
    assert(calls > 2 && inner.equals(within));
    if (error) assert.equal(error.code, 'CORRUPT'); else assert(result.every((/** @type {number} */ byte) => byte < 0x80), `${when} of ${calls}`);
  }
});

test('no more than 32 MiB are kept', () => {
  const { inflateSync } = library, size = () => it.kept.reduce((/** @type {number} */ sum, /** @type {Uint8Array} */ block) => sum + block.length, 0), data = (/** @type {number} */ n) => zlib.deflateSync(Buffer.alloc(n));
  for (const [n, kept] of [[2 ** 25, 3 * 2 ** 23], [2 ** 26, 3 * 2 ** 23]]) { // and 8 MiB in the module
    it.kept = undefined;
    assert.equal(run(() => inflateSync(data(n), 'zlib', { maxOutput: Infinity })).result.output.length, n);
    assert.equal(size(), kept);
  }
  // Here most goes where the claim says. With the blocks of the call before there would be 96 MiB at once.
  const { result } = run(() => library.gunzipSync(Buffer.concat([zlib.gzipSync(Buffer.alloc(2 ** 20)), zlib.gzipSync(Buffer.alloc(31 * 2 ** 20))])));
  assert.equal(result.length, 2 ** 25);
  assert(size() <= 2 ** 21, `${size()} bytes`);
});
