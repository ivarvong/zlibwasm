// Streams of many gigabytes, really run, across every power of two where a
// counter, a limit or a checksum could wrap.
//   node tests/big.js [--gib=9]
// Takes a minute or more; nothing is kept in memory. The input repeats a unit,
// so its CRC and what must come out are known without inflating anything.
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Inflater, crc32Combine, gunzipStream, inflateStream } from '../lib/index.js';

const gib = Number(process.argv.find((a) => a.startsWith('--gib='))?.slice(6) ?? 9), G = 2 ** 30;
if (!(gib >= 5)) throw new Error('usage: node tests/big.js [--gib=9], at least 5');
const say = (text) => console.log(`${(performance.now() / 1000).toFixed(0).padStart(5)} s  ${text}`);
const size = (n) => `${(n / G).toFixed(3)} GiB`;

/** The checksums of `unit`, `times` over: the CRC by doubling, Adler-32 in closed form. */
function repeated(unit, times) {
  let crc = 0, power = zlib.crc32(unit), length = unit.length, a = 0n, b = 0n;
  for (let left = times; left; left = Math.floor(left / 2)) { if (left % 2) crc = crc32Combine(crc, power, length); power = crc32Combine(power, power, length); length *= 2; }
  for (const byte of unit) { a += BigInt(byte); b += a; } // the two sums of one unit, from 0
  const n = BigInt(unit.length), k = BigInt(times), M = 65521n;
  return { crc, adler: Number((k * n + n * a * (k * (k - 1n) / 2n) + k * b) % M * 65536n + (1n + k * a) % M), size: unit.length * times };
}

// ---- streams ---------------------------------------------------------------------

const u32 = (n, write) => { const b = Buffer.alloc(4); b[write](n); return b; };
const HEAD = { raw: [], zlib: [0x78, 0x9c], gzip: [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3] };
/** `times` units of whole blocks, wrapped as `format`: chunks, their length and CRC, and what they hold. */
function stream(format, { packed, plain }, times, wrongBy = 0) {
  const holds = repeated(plain, times), end = Buffer.from([3, 0]); // an empty block
  const trailer = { raw: [], zlib: [u32(holds.adler, 'writeUInt32BE')], gzip: [u32(holds.crc, 'writeUInt32LE'), u32((holds.size + wrongBy) % 2 ** 32, 'writeUInt32LE')] }[format];
  const head = Buffer.from(HEAD[format]), tail = Buffer.concat([end, ...trailer]), middle = repeated(packed, times);
  return {
    format, plain, holds,
    * chunks() { yield head; for (let i = 0; i < times; i++) yield packed; yield tail; },
    length: head.length + middle.size + tail.length,
    crc: [[middle.crc, middle.size], [zlib.crc32(tail), tail.length]].reduce((crc, [next, n]) => crc32Combine(crc, next, n), head.length && zlib.crc32(head)),
  };
}
// Units of 16 MiB from some KiB, which end on a byte; and of noise in stored blocks, as much input as output.
const text = Buffer.alloc(2 ** 24, 'a unit of 32 bytes, 2^19 times. '), noise = Buffer.from(Uint32Array.from({ length: 65532 * 16 / 4 }, (_, i) => Math.imul(i ^ i >>> 7, 0x9e3779b1)).buffer);
const DENSE = { plain: text, packed: zlib.deflateRawSync(text, { finishFlush: zlib.constants.Z_FULL_FLUSH }) };
const STORED = { plain: noise, packed: Buffer.concat(Array.from({ length: 16 }, (_, i) => [Buffer.from([0, 0xfc, 0xff, 3, 0]), noise.subarray(i * 65532, (i + 1) * 65532)]).flat()) };

/** Inflate one, and check the counters after every step, and the output of some steps, of all near a power of two. */
function run({ format, plain, chunks }, options) {
  const inflater = new Inflater(), wrapping = Buffer.concat([plain, plain.subarray(0, 65536)]), powers = [1, 2, 4, 8, 16].map((g) => g * G);
  let consumed = 0, produced = 0, steps = 0;
  inflater.start(format, { inputCrc: true, ...options });
  for (const chunk of chunks()) for (let at = 0; at < chunk.length;) {
    at += inflater.push(at ? chunk.subarray(at) : chunk);
    for (let state = 'more', code; state === 'more';) {
      const before = inflater.unread.length;
      try { state = inflater.step(steps++ % 50 ? 65536 : 1 + steps % 65536); } catch (error) { code = error.code ?? assert.fail(error); }
      const { output } = inflater, from = produced % plain.length;
      if (steps % 64 === 0 || powers.some((p) => Math.abs(consumed - p) < 2 ** 18 || Math.abs(produced - p) < 2 ** 18)) assert(wrapping.subarray(from, from + output.length).equals(output), `the output differs at ${produced}`);
      consumed += before - inflater.unread.length;
      produced += output.length;
      if (inflater.consumed !== consumed || inflater.produced !== produced) assert.fail(`${inflater.consumed} and ${inflater.produced}, not ${consumed} and ${produced}`);
      if (code || state === 'done') return { end: code ?? state, consumed, produced, crc: inflater.inputCrc };
    }
  }
  return assert.fail('the stream does not end');
}

// ---- both counters, every format ----------------------------------------------------

for (const kind of [DENSE, STORED]) for (const format of ['zlib', 'gzip', 'raw']) {
  const it = stream(format, kind, Math.ceil(gib * G / kind.plain.length));
  assert.deepEqual(run(it, { expectedSize: it.holds.size, maxOutput: it.holds.size }), { end: 'done', consumed: it.length, produced: it.holds.size, crc: it.crc });
  say(`${format}, ${size(it.length)} in and ${size(it.holds.size)} out`);
}

// ---- limits, and sizes that are only right mod 2^32 -----------------------------------

for (const power of [2 ** 31, 2 ** 32, 2 ** 33]) {
  const exact = stream('gzip', DENSE, power / 2 ** 24), done = { end: 'done', consumed: exact.length, produced: power, crc: exact.crc };
  for (const options of [{ expectedSize: power }, { maxOutput: power }, { maxOutput: power + 1 }, { maxOutput: 2 ** 53 - 1 }, { maxOutput: Infinity }]) assert.deepEqual(run(exact, options), done);
  for (const [options, end, produced] of [
    [{ maxOutput: power - 1 }, 'OUTPUT_LIMIT', power - 1], [{ expectedSize: power - 1 }, 'SIZE_MISMATCH', power - 1],
    [{ expectedSize: power + 1 }, 'SIZE_MISMATCH', power], [{ expectedSize: power + 2 ** 32 }, 'SIZE_MISMATCH', power], [{ expectedSize: 2 ** 53 - 1 }, 'SIZE_MISMATCH', power],
  ]) { const got = run(exact, options); assert.deepEqual([got.end, got.produced], [end, produced], JSON.stringify(options)); }
  const wrong = run(stream('gzip', DENSE, power / 2 ** 24, 1), {});
  assert.deepEqual([wrong.end, wrong.produced], ['CORRUPT', power]);
  say(`limits around ${power}`);
}
const longer = stream('raw', DENSE, 257);
for (const maxOutput of [2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1]) assert.deepEqual([run(longer, { maxOutput }), run(longer, { expectedSize: maxOutput })].map((x) => [x.end, x.produced]), [['OUTPUT_LIMIT', maxOutput], ['SIZE_MISMATCH', maxOutput]]);
say('limits in the middle of a stream');

// ---- the streams ------------------------------------------------------------------------

const through = async (transform, source) => { let n = 0; for await (const chunk of ReadableStream.from(source).pipeThrough(transform)) n += chunk.length; return [n, await transform.result]; };
const one = stream('zlib', DENSE, 256 + 16), member = stream('gzip', DENSE, 100);
assert.deepEqual(await through(inflateStream('zlib', { expectedSize: one.holds.size }), one.chunks()), [one.holds.size, { consumed: one.length, produced: one.holds.size }]);
const members = function* () { for (let i = 0; i < 3; i++) yield* member.chunks(); };
assert.deepEqual(await through(gunzipStream(), members()), [3 * member.holds.size, { consumed: 3 * member.length, produced: 3 * member.holds.size }]);
await assert.rejects(through(gunzipStream({ maxOutput: 3 * member.holds.size - 1 }), members()), (e) => e.code === 'OUTPUT_LIMIT' && e.message.includes(`more than ${3 * member.holds.size - 1} bytes`));
say(`streams of ${size(one.holds.size)}, and of 3 members and ${size(3 * member.holds.size)}`);
