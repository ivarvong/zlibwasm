// inflateSync, gunzipSync, the checksums, and what they refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { InflateError, adler32, crc32, crc32Combine, gunzipSync, inflateSync } from '../lib/index.js';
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

test('many small members do not cost more memory than their output', () => {
  // each is a step of its own, and an array for each would be 100 times the output
  const member = zlib.gzipSync('x'), file = Buffer.alloc(member.length * 300000, member);
  const views = Object.getOwnPropertyDescriptor(globalThis, 'Uint8Array');
  let made = 0, arrays = 0;
  globalThis.Uint8Array = class extends views.value { constructor(...args) { super(...args); if (typeof args[0] === 'number') { made += args[0]; arrays++; } } };
  try { assert.equal(gunzipSync(file).length, 300000); } finally { Object.defineProperty(globalThis, 'Uint8Array', views); }
  assert(made <= 4 * 300000 && arrays < 50, `${made} bytes were allocated, in ${arrays} arrays`);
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
  for (const n of [0, 1, 7, 8, 9, 15, 16, 17, 31, 33, 5551, 5552, 5553, 5568, 11104, 65535, 65536, 65537, 69000]) {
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
