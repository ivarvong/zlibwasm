// inflateSync, gunzipSync, the checksums, and what they refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { InflateError, Inflater, adler32, crc32, crc32Combine, gunzipStream, gunzipSync, inflateStream, inflateSync } from '../lib/index.js';
import { random } from './streams.js';

const r = random(4);
const plain = Buffer.concat([Buffer.from('The quick brown fox jumps over the lazy dog. '.repeat(4000)), r.bytes(60000)]);
const compressed = { zlib: zlib.deflateSync(plain), gzip: zlib.gzipSync(plain), raw: zlib.deflateRawSync(plain) };
const failsWith = (code) => (error) => error instanceof InflateError && error.name === 'InflateError' && error.code === code;
const same = (a, b) => assert(Buffer.from(a).equals(b), `the bytes differ (${a.length} and ${b.length} of them)`);

test('finds the end of a stream in the middle of other data', () => {
  for (const [format, data] of Object.entries(compressed)) {
    const before = r.bytes(17), after = r.bytes(33);
    const { output, consumed } = inflateSync(Buffer.concat([before, data, after]), format, { offset: 17 });
    same(output, plain);
    assert.equal(consumed, data.length);
  }
});

test('takes Uint8Array, ArrayBuffer and views, and nothing else', () => {
  const copy = new Uint8Array(compressed.zlib).buffer;
  same(inflateSync(copy, 'zlib').output, plain);
  same(inflateSync(new DataView(copy), 'zlib').output, plain);
  const padded = Buffer.concat([Buffer.alloc(8, 1), compressed.zlib, Buffer.alloc(8, 1)]), at = padded.byteOffset + 8;
  same(inflateSync(new DataView(padded.buffer, at, compressed.zlib.length), 'zlib').output, plain);
  const shared = new SharedArrayBuffer(copy.byteLength);
  new Uint8Array(shared).set(new Uint8Array(copy));
  same(inflateSync(shared, 'zlib').output, plain);
  same(inflateSync(vm.runInNewContext('(b) => new Uint8Array(b).buffer')(compressed.zlib), 'zlib').output, plain); // from another realm
  const moved = new Uint8Array(copy);
  structuredClone(copy, { transfer: [copy] });
  for (const gone of [copy, moved]) assert.throws(() => inflateSync(gone, 'zlib'), /detached/);
  for (const bad of ['text', null, undefined, 5, [1, 2], {}]) assert.throws(() => inflateSync(bad, 'zlib'), TypeError);
});

test('a wrong argument is refused, not guessed at', () => {
  for (const format of ['deflate', 'GZIP', 0, undefined, 'toString']) assert.throws(() => inflateSync(compressed.zlib, format), TypeError);
  for (const bad of [NaN, -1, 1.5, '10', null]) {
    assert.throws(() => inflateSync(compressed.zlib, 'zlib', { maxOutput: bad }), RangeError);
    assert.throws(() => inflateSync(compressed.zlib, 'zlib', { expectedSize: bad }), RangeError);
    assert.throws(() => inflateSync(compressed.zlib, 'zlib', { offset: bad }), RangeError);
    assert.throws(() => gunzipSync(compressed.gzip, { maxOutput: bad }), RangeError);
  }
  assert.throws(() => inflateSync(compressed.zlib, 'zlib', { offset: compressed.zlib.length + 1 }), RangeError);
  assert.throws(() => inflateSync(compressed.zlib, 'zlib', { maxOutput: Infinity, expectedSize: Infinity }), RangeError);
  for (const options of [null, 5, 'x', { maxOuput: 5 }, Object.create({ maxOuput: 5 }), [], new Map([['maxOutput', 5]])]) {
    assert.throws(() => inflateSync(compressed.zlib, 'zlib', options), TypeError);
    assert.throws(() => gunzipSync(compressed.gzip, options), TypeError);
  }
  assert.throws(() => gunzipSync(compressed.gzip, { expectedSize: 5 }), /unknown option expectedSize, expected maxOutput/);
  for (const seed of [-1, 2 ** 32, 1.5, NaN, '1', null]) {
    assert.throws(() => crc32(plain, seed), RangeError);
    assert.throws(() => adler32(plain, seed), RangeError);
    assert.throws(() => crc32Combine(seed, 0, 1), RangeError);
    assert.throws(() => crc32Combine(0, seed, 1), RangeError);
  }
  for (const length of [undefined, -1, 0.5, NaN, Infinity, 2 ** 53, '5']) assert.throws(() => crc32Combine(1, 2, length), RangeError);
});

test('says why a stream failed', () => {
  for (const [format, data] of Object.entries(compressed)) {
    assert.throws(() => inflateSync(data.subarray(0, -1), format), failsWith('TRUNCATED'));
    assert.throws(() => inflateSync(new Uint8Array(0), format), failsWith('TRUNCATED'));
    assert.throws(() => inflateSync(data, format, { offset: data.length }), failsWith('TRUNCATED'));
  }
  const bad = Buffer.from(compressed.zlib);
  bad[bad.length - 1] ^= 1;
  assert.throws(() => inflateSync(bad, 'zlib'), (e) => failsWith('CORRUPT')(e) && /checksum/.test(e.message));
  assert.throws(() => inflateSync(zlib.deflateSync('a', { dictionary: Buffer.from('b') }), 'zlib'), failsWith('NEEDS_DICTIONARY'));
});

test('maxOutput and expectedSize hold together', () => {
  const n = plain.length, inflate = (options) => inflateSync(compressed.zlib, 'zlib', options).output.length;
  assert.equal(inflate({ maxOutput: n }), n);
  assert.equal(inflate({ expectedSize: n }), n);
  assert.equal(inflate({ expectedSize: n, maxOutput: n }), n);
  assert.throws(() => inflate({ maxOutput: n - 1 }), failsWith('OUTPUT_LIMIT'));
  assert.throws(() => inflate({ expectedSize: n, maxOutput: n - 1 }), failsWith('OUTPUT_LIMIT'));
  for (const wrong of [0, n - 1, n + 1]) assert.throws(() => inflate({ expectedSize: wrong }), failsWith('SIZE_MISMATCH'));
  assert.equal(inflateSync(zlib.deflateSync(''), 'zlib', { maxOutput: 0, expectedSize: 0 }).output.length, 0);
  // a limit is broken by a byte, not by the header of a stored block that promises more of them
  const stored = zlib.deflateSync('abcdef', { level: 0 }), cut = (end) => () => inflateSync(stored.subarray(0, 7 + end), 'zlib', { maxOutput: 3 });
  assert.throws(cut(3), failsWith('TRUNCATED'));
  assert.throws(cut(4), failsWith('OUTPUT_LIMIT'));
});

test('stops at 32 MiB unless told otherwise, and says so', () => {
  const bomb = zlib.deflateSync(Buffer.alloc(2 ** 25 + 1));
  assert.throws(() => inflateSync(bomb, 'zlib'), (e) => failsWith('OUTPUT_LIMIT')(e) && /33554432/.test(e.message));
  assert.throws(() => gunzipSync(zlib.gzipSync(Buffer.alloc(2 ** 25 + 1))), failsWith('OUTPUT_LIMIT'));
  assert.equal(inflateSync(zlib.deflateSync(Buffer.alloc(2 ** 25)), 'zlib').output.length, 2 ** 25);
  assert.equal(inflateSync(bomb, 'zlib', { maxOutput: Infinity }).output.length, 2 ** 25 + 1);
});

test('allocates for the output, not for the input or for what a header claims', () => {
  const record = zlib.deflateSync('a small record'), big = Buffer.concat([Buffer.alloc(40 << 20), record]);
  const { output } = inflateSync(big, 'zlib', { offset: 40 << 20 });
  assert.equal(output.buffer.byteLength, 14);
  for (const [format, data] of Object.entries(compressed)) for (const options of [{}, { expectedSize: plain.length }]) assert.equal(inflateSync(data, format, options).output.buffer.byteLength, plain.length);
  assert.throws(() => inflateSync(record, 'zlib', { expectedSize: 2 ** 40, maxOutput: Infinity }), failsWith('SIZE_MISMATCH'));
});

/** The sizes of the arrays that the library allocates in this call, and what it returns. */
function allocations(run) {
  crc32(new Uint8Array(0)); // the first call of all makes an instance
  const real = Object.getOwnPropertyDescriptor(globalThis, 'Uint8Array'), { allocUnsafeSlow } = Buffer, sizes = [];
  Buffer.allocUnsafeSlow = (size) => { const before = sizes.length, made = allocUnsafeSlow(size); sizes.splice(before, Infinity, size); return made; }; // that of workerd makes a Uint8Array
  globalThis.Uint8Array = class extends real.value { constructor(...args) { super(...args); if (typeof args[0] === 'number') sizes.push(args[0]); } };
  try { return { result: run(), sizes, all: sizes.reduce((a, b) => a + b, 0) }; } finally { Object.defineProperty(globalThis, 'Uint8Array', real); Buffer.allocUnsafeSlow = allocUnsafeSlow; }
}

test('one array if the size is known, and few if it is not', () => {
  const n = 9e6, big = Buffer.alloc(n, r.bytes(20000)), data = { zlib: zlib.deflateSync(big), gzip: zlib.gzipSync(big) };
  const claims = (claim, end = data.gzip.subarray(0, -4)) => { const size = Buffer.alloc(4); size.writeUInt32LE(claim); return Buffer.concat([end, size]); };
  assert.deepEqual(allocations(() => inflateSync(data.zlib, 'zlib', { expectedSize: n })).sizes, [n]);
  assert.deepEqual(allocations(() => gunzipSync(data.gzip)).sizes.filter((size) => size > 4), [n]); // from the size at its end, which takes 4
  // not known: they grow, up to 1 MiB each, and are joined in the end. A call right after that uses the same ones.
  const { result, sizes, all } = allocations(() => inflateSync(data.zlib, 'zlib'));
  assert(big.equals(result.output) && sizes.length <= 16 && all <= 2 * n + 2 ** 20 && Math.max(...sizes.slice(0, -1)) <= 2 ** 20 && sizes.at(-1) === n, String(sizes));
  assert.deepEqual(allocations(() => inflateSync(data.zlib, 'zlib')).sizes, [n]);
  // a claim is worth nothing if this input cannot make so much, or if that is more than allowed; and one of less costs little
  for (const [claim, options] of [[2 ** 32 - 1, { maxOutput: Infinity }], [2 ** 26, {}], [0, {}], [1000, {}]]) {
    const bad = allocations(() => assert.throws(() => gunzipSync(claims(claim), options), failsWith('CORRUPT')));
    assert(bad.all <= n + 2 ** 20, `${bad.sizes} for ${claim}`);
  }
  const before = Buffer.concat([Buffer.alloc(2e6), zlib.deflateSync('a small record')]); // nor does it count what comes before the stream
  assert(allocations(() => assert.throws(() => inflateSync(before, 'zlib', { offset: 2e6, expectedSize: 2 ** 30, maxOutput: Infinity }), failsWith('SIZE_MISMATCH'))).all < 1000);
  const steps = Buffer.concat([Buffer.alloc(2e6), zlib.deflateSync(Buffer.alloc(100000))]); // room is made after the first step, and that record has only one
  assert(allocations(() => assert.throws(() => inflateSync(steps, 'zlib', { offset: 2e6, expectedSize: 2 ** 30, maxOutput: Infinity }), failsWith('SIZE_MISMATCH'))).all < 3 * 100000);
  assert.deepEqual(allocations(() => gunzipSync(data.gzip, { maxOutput: n })).sizes.filter((size) => size > 4), [n]); // as much as is allowed is allowed
  const middling = zlib.deflateSync(big.subarray(0, 100000)); // two steps
  assert(allocations(() => inflateSync(middling, 'zlib')).all <= 3 * 100000);
  // 258 bytes from 2 bits is as good as it gets, and that is believed
  const zeros = zlib.gzipSync(Buffer.alloc(n), { level: 9 });
  assert(n / zeros.length > 1000 && n / zeros.length < 1032);
  assert.deepEqual(allocations(() => gunzipSync(zeros)).sizes.filter((size) => size > 4), [n]);
  // what comes out in one step is copied once, into arrays of its size
  for (const small of ['', 'x', 'a bit more']) {
    const { all, sizes } = allocations(() => [inflateSync(zlib.deflateSync(small), 'zlib'), inflateSync(zlib.gzipSync(small), 'gzip', { expectedSize: small.length })]);
    assert(sizes.length <= 4 && all <= 2 * small.length, String(sizes));
  }
});

test('nothing is copied but for what goes into the inflater and what comes out', async () => {
  // a copy of all the rest for each piece of 64 KiB would make the time grow with the square of the size
  const data = new Uint8Array(zlib.deflateSync(r.bytes(300000))), file = zlib.gzipSync(plain), files = new Uint8Array(Buffer.concat([file, file, file]));
  let copied = 0;
  const { slice } = Uint8Array.prototype;
  Uint8Array.prototype.slice = function (...args) { const part = slice.apply(this, args); copied += part.length; return part; };
  try {
    crc32(data);
    adler32(data);
    inflateSync(data, 'zlib');
    gunzipSync(files);
    assert(copied <= 4, `${copied} bytes`); // the size at the end
    const { readable, writable } = inflateStream('zlib'), writer = writable.getWriter(), writing = writer.write(data).then(() => writer.close());
    for await (const _ of readable);
    await writing;
    assert(copied <= 4 + 300000, `${copied} bytes`);
  } finally { delete Uint8Array.prototype.slice; }
});

test('a small stream does not pay for what lies behind it', () => {
  const small = zlib.deflateSync('one of many objects in a pack'), pack = Buffer.concat([small, Buffer.alloc(200000)]), { set } = Uint8Array.prototype;
  let copied = 0;
  Uint8Array.prototype.set = function (from, at) { copied += from.length; set.call(this, from, at); };
  try { inflateSync(pack, 'zlib'); } finally { delete Uint8Array.prototype.set; }
  assert(copied >= small.length && copied <= 4096, `${copied} bytes went in`);
});

test('many small members do not cost more memory than their output', () => {
  // each is a step of its own, and an array for each would be 100 times the output
  const member = zlib.gzipSync('x'), file = Buffer.alloc(member.length * 300000, member), { result, sizes, all } = allocations(() => gunzipSync(file));
  assert.equal(result.length, 300000);
  assert(all <= 4 * 300000 && sizes.length < 50, `${all} bytes were allocated, in ${sizes.length} arrays`);
});

test('an error leaves nothing behind for the next call', () => {
  for (let i = 0; i < 10; i++) {
    assert.throws(() => inflateSync(compressed.gzip, 'zlib'), failsWith('CORRUPT'));
    assert.throws(() => inflateSync(compressed.raw.subarray(0, 100), 'raw'), failsWith('TRUNCATED'));
    same(inflateSync(compressed.zlib, 'zlib').output, plain);
  }
});

test('gunzipSync reads every member of a file', () => {
  const pieces = [plain, Buffer.alloc(0), Buffer.from('b'), r.bytes(100000)], members = pieces.map((p) => zlib.gzipSync(p)), whole = Buffer.concat(pieces);
  same(gunzipSync(Buffer.concat(members)), whole);
  same(gunzipSync(Buffer.concat([...members, Buffer.alloc(100000)])), whole);                       // padding after
  same(gunzipSync(Buffer.concat(members.flatMap((m) => [m, Buffer.alloc(512)]))), whole);         // and between
  assert.equal(gunzipSync(Buffer.concat(members), { maxOutput: whole.length }).length, whole.length);
  for (const less of [plain.length - 1, whole.length - 1]) assert.throws(() => gunzipSync(Buffer.concat(members), { maxOutput: less }), (e) => failsWith('OUTPUT_LIMIT')(e) && e.message.includes(`more than ${less} bytes`));
});

test('gunzipSync takes a damaged file for what it is', () => {
  const member = zlib.gzipSync('hello');
  assert.throws(() => gunzipSync(new Uint8Array(0)), failsWith('TRUNCATED'));
  assert.throws(() => gunzipSync(Buffer.concat([member, member.subarray(0, 1)])), failsWith('TRUNCATED'));
  assert.throws(() => gunzipSync(Buffer.concat([member, member.subarray(0, -1)])), failsWith('TRUNCATED'));
  assert.throws(() => gunzipSync(Buffer.concat([member, Buffer.from('junk')])), failsWith('TRAILING_DATA'));
  assert.throws(() => gunzipSync(Buffer.concat([member, Buffer.from([0, 0, 1])])), failsWith('TRAILING_DATA'));
  assert.throws(() => gunzipSync(Buffer.concat([member, Buffer.from([0x1f, 0x8c])])), failsWith('CORRUPT'));
  assert.throws(() => gunzipSync(Buffer.concat([Buffer.alloc(1), member])), failsWith('CORRUPT')); // no padding before
});

test('checksums, of any length, alignment and seed', () => {
  const naive = (data) => { let a = 1, b = 0; for (const byte of data) { a = (a + byte) % 65521; b = (b + a) % 65521; } return b * 65536 + a; };
  const noise = r.bytes(70000);
  for (const n of [0, 1, 7, 8, 9, 15, 16, 17, 31, 33, 63, 64, 65, 5503, 5504, 5505, 5568, 11008, 65535, 65536, 65537, 69000]) {
    const at = r(100), data = noise.subarray(at, at + n), full = Buffer.alloc(n, 255), cut = r(n + 1);
    assert.equal(crc32(data), zlib.crc32(data));
    assert.equal(crc32(data.subarray(cut), crc32(data.subarray(0, cut))), zlib.crc32(data));
    assert.equal(adler32(data), naive(data));
    assert.equal(adler32(full), naive(full)); // the largest sums
    assert.equal(adler32(data.subarray(cut), adler32(data.subarray(0, cut))), naive(data));
    assert.equal(crc32Combine(crc32(data.subarray(0, cut)), crc32(data.subarray(cut)), n - cut), zlib.crc32(data));
  }
  // 2^40 zero bytes: combining a CRC with itself 40 times over must agree
  let crc = crc32(new Uint8Array(1));
  for (let i = 0; i < 40; i++) crc = crc32Combine(crc, crc, 2 ** i);
  assert.equal(crc32Combine(0, crc, 2 ** 40), crc);
  assert.equal(crc32Combine(crc32(new Uint8Array(1)), crc32Combine(crc, 0, 0), 2 ** 40), crc32Combine(crc, crc32(new Uint8Array(1)), 1));
  assert.throws(() => crc32('text'), TypeError);
});

test('the size at the end of a .gz file is only a guess', () => {
  const plain = r.bytes(100000), good = zlib.gzipSync(plain), second = zlib.gzipSync('second');
  const same = (output, expected) => assert(expected.equals(output) && output.buffer.byteLength === expected.length);
  same(gunzipSync(good), plain);
  same(gunzipSync(Buffer.concat([good, second])), Buffer.concat([plain, Buffer.from('second')])); // too small
  same(gunzipSync(Buffer.concat([good, Buffer.alloc(9)])), plain);                                 // zero
  for (const claim of [0, 1, 99999, 100001, 200000, 2 ** 25, 2 ** 25 + 1, 2 ** 32 - 1]) {
    const behind = Buffer.alloc(4);
    behind.writeUInt32LE(claim);
    if (claim) assert.throws(() => gunzipSync(Buffer.concat([good, behind]), { maxOutput: Infinity }), failsWith('TRAILING_DATA'));
    same(inflateSync(Buffer.concat([good, behind]), 'gzip').output, plain);
  }
});

test('a view that no longer fits its buffer is an error, not empty input', async () => {
  const [one, two, three] = ['one ', 'two ', 'three'].map((text) => new Uint8Array(zlib.gzipSync(text)));
  const buffer = new ArrayBuffer(two.length, { maxByteLength: two.length });
  new Uint8Array(buffer).set(two);
  const views = [new Uint8Array(buffer, 0, two.length), Buffer.from(buffer, 0, two.length), new Uint8Array(buffer, 12), new DataView(buffer, 0, two.length)];
  buffer.resize(10); // and it is not detached
  for (const view of views) for (const use of [crc32, adler32, gunzipSync, (data) => inflateSync(data, 'gzip'), (data) => new Inflater().push(data)]) assert.throws(() => use(view), TypeError);
  assert.throws(() => crc32(views[0]), /does not fit its ArrayBuffer/);
  for (const empty of [new Uint8Array(0), new Uint8Array(buffer, 10), new Uint8Array(new SharedArrayBuffer(0)), new Float64Array(0), new DataView(buffer, 0, 0)]) assert.equal(crc32(empty), 0);

  // between two members its loss would not be noticed
  const { readable, writable } = gunzipStream(), writer = writable.getWriter();
  const read = new Response(readable).text();
  const write = (async () => { for (const chunk of [one, views[0], three]) await writer.write(chunk); await writer.close(); })();
  await Promise.all([assert.rejects(read, TypeError), assert.rejects(write, TypeError)]);
});

test('a shared buffer that grows while a chunk is copied does not reach the window', () => {
  const inflater = new Inflater(), { memory } = inflater, window = inflater.unread.byteOffset + 65536, most = memory.length - window + 65536; // the input region and all that is behind it
  const shared = new SharedArrayBuffer(65536, { maxByteLength: most }), chunk = new Uint8Array(shared); // as long as the buffer is
  inflater.start('raw');
  const before = memory.slice(window);
  // stands in for another thread that is just in time
  inflater.memory = /** @type {any} */ ({ set(/** @type {Uint8Array} */ data, /** @type {number} */ at) { shared.grow(most); new Uint8Array(shared).fill(1); memory.set(data, at); } });
  assert.equal(inflater.push(chunk), 65536);
  same(memory.slice(window), before);
});

/** Runs `use` where new memory holds what was there before, on every engine. */
function dirty(use) {
  const { allocUnsafeSlow } = Buffer;
  let made = 0;
  Buffer.allocUnsafeSlow = (size) => { made++; return Buffer.from(new ArrayBuffer(size)).fill(0xaa); };
  try { use(); } finally { Buffer.allocUnsafeSlow = allocUnsafeSlow; }
  return made;
}

test('no byte of the output is one that nobody has written', () => {
  // The output is as it should be only if each byte has been written. Those around the sizes of the blocks, and of the claims, are the ones to miss.
  const made = dirty(() => {
    for (const size of [65535, 65536, 65537, 131071, 131072, 131073, 262144, 524289, 2 ** 20 + 1, 2 ** 21, 3 * 2 ** 20 + 5]) {
      const plain = Buffer.alloc(size, r.bytes(999)), zlibbed = zlib.deflateSync(plain), gzipped = zlib.gzipSync(plain), claim = (n) => { const file = Buffer.from(gzipped); file.writeUInt32LE(n, file.length - 4); return file; };
      same(inflateSync(zlibbed, 'zlib').output, plain);
      same(inflateSync(zlibbed, 'zlib', { expectedSize: size }).output, plain);
      same(gunzipSync(gzipped), plain);
      same(gunzipSync(Buffer.concat([gzipped, gzipped])), Buffer.concat([plain, plain])); // the claim is for half of it
      same(gunzipSync(Buffer.concat([gzipped, zlib.gzipSync('x')])), Buffer.concat([plain, Buffer.from('x')])); // and here for a byte
      for (const wrong of [size - 1, size + 1]) {
        assert.throws(() => inflateSync(zlibbed, 'zlib', { expectedSize: wrong }), failsWith('SIZE_MISMATCH'));
        assert.throws(() => gunzipSync(claim(wrong)), failsWith('CORRUPT'));
      }
    }
  });
  assert(made > 50);
});

/** The library as it is before its first call, and without anything it may have kept. @param {string} name @returns {Promise<typeof import('../lib/index.js')>} */
async function anew(name) {
  const library = await import(`../lib/zlibwasm.js?${name}`);
  library.provide(() => new WebAssembly.Module(fs.readFileSync(new URL('../lib/inflate.wasm', import.meta.url))));
  return library;
}

test('blocks are kept for the next call, but not from the garbage collector, and are not needed', async () => {
  // a file of two members needs them: its last bytes are the size of the second, which has none
  const file = (/** @type {Buffer} */ plain) => Buffer.concat([zlib.gzipSync(plain), zlib.gzipSync('')]);
  const given = /** @type {any} */ (globalThis), { WeakRef: Real } = given, big = Buffer.alloc(3e6, r.bytes(999)), data = file(big), other = Buffer.alloc(2e6, r.bytes(999)), more = file(other);
  same(gunzipSync(data), big);
  const first = gunzipSync(data), second = gunzipSync(more);
  same(first, big); // it is not in the blocks
  same(second, other);
  // The first has the memory it is told to keep, the second has always just lost it, and in the third nothing can be kept, as in some Workers.
  for (const [name, WeakRef, blocks] of /** @type {[string, any, number[]]} */ ([
    ['kept', class { constructor(/** @type {any} */ it) { this.it = it; } deref() { return this.it; } }, [7, 0, 1]], ['lost', class { deref() {} }, [7, 6, 8]], ['none', undefined, [7, 6, 8]],
  ])) {
    const library = await anew(name), sizes = /** @type {number[]} */ ([]), { Uint8Array: Plain } = given;
    given.WeakRef = WeakRef;
    given.Uint8Array = new Proxy(Plain, { construct(target, args, self) { if (typeof args[0] === 'number') sizes.push(args[0]); return Reflect.construct(target, args, self); } });
    const outputs = [], counts = [];
    try {
      for (const it of [data, more, file(Buffer.alloc(4e6))]) { const before = sizes.length; outputs.push(library.gunzipSync(it)); counts.push(sizes.length - before); }
    } finally { given.WeakRef = Real; given.Uint8Array = Plain; }
    same(outputs[0], big);
    same(outputs[1], other);
    same(outputs[2], Buffer.alloc(4e6));
    if ('Bun' in globalThis) continue; // it does not ask for the Proxy
    assert.deepEqual(counts, blocks, name);
    // each as large as all before it, from 64 KiB to 1 MiB
    assert.deepEqual(sizes.slice(0, 7), [16, 16, 17, 18, 19, 20, 20].map((n) => 2 ** n));
  }
});

test('where there is no Buffer, or another one than that of Node, the output is the same', () => {
  const plain = Buffer.alloc(3e5, r.bytes(999)), data = zlib.deflateSync(plain), given = /** @type {any} */ (globalThis), { Buffer: Real } = given;
  for (const other of [undefined, {}, { allocUnsafeSlow: (/** @type {number} */ size) => new Uint8Array(new ArrayBuffer(size + 8), 8).fill(7) }]) { // the last one hands out a part of something larger
    let sized, unsized;
    given.Buffer = other;
    try { sized = inflateSync(data, 'zlib', { expectedSize: 3e5 }).output; unsized = inflateSync(data, 'zlib').output; } finally { given.Buffer = Real; }
    for (const output of [sized, unsized]) { same(output, plain); assert.equal(output.buffer.byteLength, 3e5); }
  }
});

test('a Buffer that is not that of Node gets no special treatment, and there may be none', async () => {
  class Other extends Uint8Array { static allocUnsafeSlow = Buffer.allocUnsafeSlow; subarray() { return assert.fail('subarray was called'); } }
  const given = /** @type {any} */ (globalThis), { Buffer: Real, process: ours } = given, plain = r.bytes(1e5), data = new Other(zlib.deflateSync(Buffer.concat([plain, plain])));
  let library;
  for (const [i, [theirs, process]] of [[Other, undefined], [Other, { versions: {} }], [undefined, ours]].entries()) {
    given.Buffer = theirs;
    given.process = process;
    try { library = await anew(`other-${i}`); } finally { given.Buffer = Real; given.process = ours; }
    same(library.inflateSync(data, 'zlib').output, Buffer.concat([plain, plain]));
    same(library.gunzipSync(new Other(zlib.gzipSync(plain))), plain);
    const inflater = new library.Inflater();
    assert.equal(inflater.push(data), 65536);
  }
});
