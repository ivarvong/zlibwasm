// The Inflater: driven by hand, one step at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { InflateError, Inflater, crc32 } from '../lib/index.js';
import { run } from './check.js';
import { Bits, DISTANCES, LENGTHS, dynamicHeader, random, reference } from './streams.js';

const r = random(5);
const failsWith = (code) => (error) => error instanceof InflateError && error.code === code;

test('streams back to back, each with a header, from input in pieces of any size', () => {
  // What a pack file or a log looks like: [length, crc of the compressed data] and a stream, again and again.
  const plains = Array.from({ length: 200 }, () => r.bytes(r(300)).map((b) => b % 7)), records = plains.map((plain) => {
    const data = zlib.deflateSync(plain), header = Buffer.alloc(8);
    header.writeUInt32LE(plain.length, 0);
    header.writeUInt32LE(zlib.crc32(Buffer.concat([header.subarray(0, 4), data])), 4);
    return Buffer.concat([header, data]);
  });
  const file = Buffer.concat(records);
  for (const size of [1, 13, 1000, file.length]) {
    const inflater = new Inflater();
    let at = 0;
    const feed = () => { at += inflater.push(file.subarray(at, at + size)); };
    for (const [i, plain] of plains.entries()) {
      while (inflater.unread.length < 8) feed();
      const header = Buffer.from(inflater.unread.subarray(0, 8)), parts = [];
      inflater.skip(8);
      inflater.start('zlib', { expectedSize: header.readUInt32LE(0), inputCrc: crc32(header.subarray(0, 4)) });
      for (let state; state !== 'done';) {
        state = inflater.step();
        parts.push(inflater.output.slice());
        if (state === 'input') feed();
      }
      assert(Buffer.concat(parts).equals(plain));
      assert.equal(inflater.consumed, records[i].length - 8);
      assert.equal(inflater.inputCrc, header.readUInt32LE(4));
    }
    assert.equal(inflater.unread.length, 0);
    assert.equal(at, file.length);
  }
});

test('start sets everything back, whatever came before', () => {
  const inflater = new Inflater();
  const blank = (inputCrc) => assert.deepEqual([inflater.outputEnd - inflater.outputStart, inflater.consumed, inflater.produced, inflater.inputCrc], [0, 0, 0, inputCrc]);
  for (let i = 0; i < 3; i++) {
    inflater.push(zlib.deflateSync('some output'));
    inflater.start('zlib');
    blank(0);
    assert.equal(inflater.step(), 'done');
    assert.equal(inflater.inputCrc, 0); // nobody asked for it
    inflater.start('raw', { inputCrc: 5 });
    blank(5);
    assert.equal(inflater.step(), 'input');
    blank(5);
  }
});

test('output is a range of memory, and that never moves', () => {
  const inflater = new Inflater(), { memory } = inflater, plain = r.bytes(300000), data = zlib.deflateSync(plain);
  let at = 0, made = 0;
  inflater.start('zlib');
  for (let state; state !== 'done';) {
    state = inflater.step(5000);
    assert.equal(inflater.memory, memory);
    for (const view of [inflater.output, inflater.unread]) assert.equal(view.buffer, memory.buffer); // and no copy
    assert.equal(plain.compare(memory, inflater.outputStart, inflater.outputEnd, made, made + inflater.outputEnd - inflater.outputStart), 0);
    made += inflater.output.length;
    if (state === 'input') at += inflater.push(data.subarray(at));
  }
  assert.equal(made, plain.length);
  assert.equal(inflater.produced, plain.length);
  assert.equal(memory.length, 3 * 65536);
});

test('push takes what fits, and never more than there is', () => {
  const inflater = new Inflater();
  assert.equal(inflater.push(new Uint8Array(10)), 10);
  assert.equal(inflater.push(new Uint8Array(100000)), 65526);
  assert.equal(inflater.push(new Uint8Array(1)), 0);
  assert.equal(inflater.unread.length, 65536);
  assert.throws(() => inflater.push('text'), TypeError);
  inflater.skip(1000);
  assert.equal(inflater.push(new Uint8Array(100000)), 1000);
  for (const n of [-1, 1.5, NaN, 65537, 2 ** 32]) assert.throws(() => inflater.skip(n), RangeError);
  inflater.reset();
  assert.equal(inflater.unread.length, 0);
});

test('step needs a stream, and a sensible budget', () => {
  const inflater = new Inflater();
  assert.throws(() => inflater.step(), /call start\(\) before step\(\)/);
  inflater.start('raw');
  assert.equal(inflater.step(), 'input');
  for (const budget of [0, -1, NaN, 1.5, Infinity, '100', true, null]) assert.throws(() => inflater.step(budget), RangeError);
  assert.throws(() => inflater.start('lz4'), TypeError); // and the raw stream is not carried on by accident
  assert.throws(() => inflater.step(), /call start\(\)/);
  inflater.start('raw');
  inflater.reset();
  assert.throws(() => inflater.step(), /call start\(\)/);
});

test('start refuses what it does not know, and a CRC that is none', () => {
  const inflater = new Inflater();
  for (const options of [null, 'x', { expectSize: 5 }]) assert.throws(() => inflater.start('raw', options), TypeError);
  for (const inputCrc of [-1, 2 ** 32, NaN, '5', null]) assert.throws(() => inflater.start('raw', { inputCrc }), RangeError);
  assert.throws(() => inflater.step(), /call start\(\)/);
  inflater.start('raw', { inputCrc: 0 }); // a seed of 0 is a seed
  inflater.push(Buffer.from([3, 0]));
  assert.equal(inflater.step(), 'done');
  assert.equal(inflater.inputCrc, crc32(Buffer.from([3, 0])));
});

test('a step takes at most 64 KiB in and makes at most 64 KiB, whatever the budget', () => {
  const inflater = new Inflater(), data = zlib.deflateSync(Buffer.alloc(300000));
  for (const budget of [1e9, 65537, 65536, undefined]) {
    inflater.reset();
    inflater.push(data);
    inflater.start('zlib');
    assert.equal(inflater.step(budget), 'more');
    assert.equal(inflater.output.length, 65536);
  }
});

test('counts beyond 4 GiB are put together from both halves', () => {
  // the module's side of it is in module.test.js
  const memory = { buffer: new ArrayBuffer(65536) }, result = new Uint32Array(memory.buffer, 64, 10);
  const inflater = new Inflater({ memory, result: { value: 64 }, begin() {}, start() { result.set([5, 3, 7, 2], 4); }, step: () => 0 });
  inflater.start('raw');
  assert.equal(inflater.consumed, 3 * 2 ** 32 + 5);
  assert.equal(inflater.produced, 2 * 2 ** 32 + 7);
  inflater.start('raw', { expectedSize: 2 * 2 ** 32 + 7 });
  assert.equal(inflater.step(), 'done');
  inflater.start('raw', { expectedSize: 7 });
  assert.throws(() => inflater.step(), failsWith('SIZE_MISMATCH'));
});

test('after a refused start, and after reset, nothing of the last stream is left', () => {
  const inflater = new Inflater(), nothing = () => assert.deepEqual([inflater.output.length, inflater.outputStart, inflater.outputEnd, inflater.consumed, inflater.produced, inflater.inputCrc], [0, 0, 0, 0, 0, 0]);
  const past = () => { inflater.reset(); inflater.push(zlib.deflateSync('somebody else')); inflater.start('zlib', { inputCrc: true }); assert.equal(inflater.step(), 'done'); };
  nothing();
  past();
  // a size that the data claims, so not a mistake of the caller
  assert.throws(() => inflater.start('zlib', { maxOutput: 100, expectedSize: 101 }), failsWith('OUTPUT_LIMIT'));
  nothing();
  past();
  assert.throws(() => inflater.start('zip'), TypeError);
  nothing();
  past();
  inflater.reset();
  nothing();
});

test('not a byte more than maxOutput or expectedSize, also if that is nothing', () => {
  const inflater = new Inflater(), data = zlib.deflateSync('abc');
  for (const [options, code] of [[{ maxOutput: 0 }, 'OUTPUT_LIMIT'], [{ expectedSize: 0 }, 'SIZE_MISMATCH'], [{ maxOutput: 2 }, 'OUTPUT_LIMIT'], [{ expectedSize: 2, maxOutput: 9 }, 'SIZE_MISMATCH']]) {
    inflater.reset();
    inflater.push(data);
    inflater.start('zlib', options);
    assert.throws(() => inflater.step(), failsWith(code));
    assert.equal(Buffer.from(inflater.output).toString(), 'abc'.slice(0, options.expectedSize ?? options.maxOutput));
    assert.equal(inflater.produced, options.expectedSize ?? options.maxOutput);
  }
});

test('an error stays until the next start', () => {
  const inflater = new Inflater(), good = zlib.deflateSync('fine');
  inflater.push(Buffer.concat([Buffer.from([0x78, 0x9c, 0xff, 0xff]), good]));
  inflater.start('zlib');
  for (let i = 0; i < 3; i++) assert.throws(() => inflater.step(), failsWith('CORRUPT'));
  inflater.reset();
  inflater.push(good);
  inflater.start('zlib', { expectedSize: 5 });
  for (let i = 0; i < 3; i++) assert.throws(() => inflater.step(), failsWith('SIZE_MISMATCH'));
  inflater.reset();
  inflater.push(good);
  inflater.start('zlib');
  assert.equal(inflater.step(), 'done');
  assert.equal(Buffer.from(inflater.output).toString(), 'fine');
  assert.equal(inflater.step(), 'done');
  assert.equal(inflater.output.length, 0);
});

test('a budget bounds the blocks of a step too, not only its bytes', () => {
  // The cheapest way to make a decoder work: blocks with nothing in them but a table to build.
  const bits = new Bits(), litlens = Array(257).fill(0);
  for (let i = 0; i < 9; i++) litlens[i] = i + 1;
  litlens[256] = 10; litlens[9] = 10;
  let blocks = 0;
  for (; bits.length < 65000; blocks++) { const [literal] = dynamicHeader(bits, 0, litlens, [1]); bits.code(literal[256]); }
  const inflater = new Inflater();
  inflater.push(bits.done());
  inflater.start('raw');
  let steps = 1;
  while (inflater.step(4096) !== 'input') steps++;
  assert(blocks / steps <= 4096 / 1024, `${blocks} blocks in ${steps} steps`);
  // empty blocks of the fixed code: 10 bits each, 52,000 of them in 64 KiB
  const tiny = new Bits();
  while (tiny.length < 65000) tiny.put(0, 1).put(1, 2).put(0, 7);
  inflater.reset();
  inflater.push(tiny.done());
  inflater.start('raw');
  for (steps = 1; inflater.step() !== 'input';) steps++;
  assert(steps >= 52000 / 64, `${steps} steps`);
  assert(steps <= 52000 / 60, `${steps} steps`); // and it is not used up before its time
});

test('going over the tables a second time counts too', () => {
  // Each block makes 150 or 300 bytes, just enough for that. So a step of 16 KiB has room for 5 or 6 blocks of 1 + 2 KiB, and
  // for one less if their codes have 8 bits. If the blocks are a bit smaller, it has for 10 or more.
  for (const [distinct, bytes, least, most] of [[2, 150, 16, 20], [2, 300, 19, 23], [128, 300, 19, 24], [2, 100, 7, 10]]) {
    const bits = new Bits(), litlens = Array(257).fill(0), blocks = 100, inflater = new Inflater();
    for (let i = 0; i < distinct; i++) litlens[i] = Math.log2(distinct) + 1;
    litlens[256] = 1;
    for (let b = 1; b <= blocks; b++) {
      const [literal] = dynamicHeader(bits, b === blocks ? 1 : 0, litlens, [1]);
      for (let i = 0; i < bytes; i++) bits.code(literal[i % distinct]);
      bits.code(literal[256]);
    }
    const data = bits.done();
    let steps = 0, state;
    inflater.start('raw');
    for (let at = 0; state !== 'done'; at += inflater.push(data.subarray(at))) { state = inflater.step(16384); if (inflater.output.length) steps++; }
    assert(steps >= least && steps <= most, `${steps} steps for blocks of ${bytes} with ${distinct} literals`);
  }
});

const LONG = [257, 258, 259, 260, 261, 262, 263, 264, 265, 268, 273]; // 3 to 12, 17, 18, and 35 to 42 bytes
/** A block of matches and a few literals, nearly all of them in entries that take two codes at once. `far` has the symbols of the distances. */
function joined(far) {
  const bits = new Bits(), lengths = Array(286).fill(0);
  for (const symbol of [65, 66, 67, 68, 256, ...LONG]) lengths[symbol] = 4;
  const [literal, back] = dynamicHeader(bits, 1, lengths, Array.from({ length: 30 }, (_, i) => (i < 2 ? 4 : 5)));
  const some = (n) => { while (n--) bits.code(literal[65 + r(4)]); };
  some(600);
  for (let i = 0; i < 700; i++) {
    const symbol = r.pick(LONG), [, extra] = LENGTHS[symbol - 257], distance = far[r(far.length)];
    bits.code(literal[symbol]).put(r(2 ** extra), extra).code(back[distance]).put(r(2 ** DISTANCES[distance][1]), DISTANCES[distance][1]);
    if (r(3) === 0) some(1 + r(5));
  }
  return bits.code(literal[256]).done();
}

test('entries that take two codes: a pause at every byte of the input and of the output, and an end too', () => {
  const inflater = new Inflater();
  for (const far of [[0, 1, 2, 3, 4, 5, 6, 7], [8, 9, 12, 17]]) {
    const data = joined(far), { output } = reference(data, 'raw'), size = output.length;
    const same = (got, what) => assert(got.kind === 'done' && got.output.equals(output) && got.consumed === data.length, what);
    for (let at = 0; at <= data.length; at++) { let n = 0; same(run(inflater, data, 'raw', { piece: () => (n++ ? data.length : at || 1) }), `the input in two at ${at}`); }
    for (let at = 1; at <= size; at++) { let n = 0; same(run(inflater, data, 'raw', { budget: () => (n++ ? 65536 : at) }), `the first step of ${at}`); }
    for (let limit = 0; limit < size; limit++) {
      const got = run(inflater, data, 'raw', { maxOutput: limit });
      assert(got.code === 'OUTPUT_LIMIT' && got.output.equals(output.subarray(0, limit)), `a limit of ${limit}`);
    }
    for (let end = data.length - 300; end < data.length; end++) {
      const got = run(inflater, data.subarray(0, end), 'raw');
      assert(got.kind === 'truncated' && got.output.equals(output.subarray(0, got.output.length)) && output.length - got.output.length < 40 * (data.length - end + 2), `cut off at ${end}`);
    }
    for (const budget of [1, 2, 3, 16, 31, 32, 33, 387, 388, 389, 1000]) same(run(inflater, data, 'raw', { budget: () => budget }), `steps of ${budget}`);
  }
});

test('a literal comes out as soon as its bits are there, though its entry holds two', () => {
  // 'a' has one bit. After some 2000 of them the table holds "aa", and that needs one more than a byte has left.
  const lengths = Array(257).fill(0), bits = new Bits(), header = 17 + 19 * 3 + 258 * 4;
  lengths[97] = 1; lengths[98] = lengths[256] = 2;
  const [literal] = dynamicHeader(bits, 1, lengths, [1]);
  for (let i = 0; i < 40000; i++) bits.code(literal[97]);
  const data = bits.done(), inflater = new Inflater();
  inflater.start('raw');
  let at = inflater.push(data.subarray(0, 4000));
  while (inflater.step() !== 'input');
  for (; at < 4100; at += inflater.push(data.subarray(at, at + 1))) {
    assert.equal(inflater.step(), 'input');
    assert.equal(inflater.produced, at * 8 - header);
  }
});

test('no more bits are asked for than the stream has, though the next entry seems to need them', () => {
  // The last match needs a code of 3 bits, 110, for its distance. While only the 1 is there it looks like 10, a distance with 13 more bits.
  const far = Array(30).fill(0);
  far[0] = 1; far[29] = 2; far[2] = far[3] = 3;
  for (const n of [2, 3]) for (let shift = 0; shift < 8; shift++) {
    const lengths = Array(258).fill(0);
    lengths[256] = 1; lengths[65] = 2; lengths[257] = n;
    if (n === 3) lengths[66] = 3;
    const bits = new Bits(), [literal, back] = dynamicHeader(bits, 1, lengths, far);
    for (let i = 0; i < 25000; i++) bits.code(literal[65]);
    for (let i = 0; i < shift; i++) if (n === 3) bits.code(literal[66]); else bits.code(literal[257]).code(back[0]); // 3 bits, so that the end comes to lie everywhere
    const data = bits.code(literal[257]).code(back[2]).code(literal[256]).done(), { output } = reference(data, 'raw');
    for (const piece of [1, data.length]) { const got = run(new Inflater(), data, 'raw', { piece: () => piece }); assert(got.kind === 'done' && got.output.equals(output), `a length of ${n} bits after ${shift} others, ${piece} bytes at a time: ${got.kind}`); }
  }
});

test('two inflaters do not know of each other', () => {
  const [a, b] = [new Inflater(), new Inflater()], plains = [r.bytes(200000), r.bytes(200000)], got = [[], []];
  const data = plains.map((plain) => zlib.deflateSync(plain)), at = [0, 0], over = [false, false];
  [a, b].forEach((inflater) => inflater.start('zlib'));
  while (!over[0] || !over[1]) [a, b].forEach((inflater, i) => {
    if (over[i]) return;
    const state = inflater.step(3000 + i);
    got[i].push(inflater.output.slice());
    if (state === 'input') at[i] += inflater.push(data[i].subarray(at[i], at[i] + 7000));
    over[i] = state === 'done';
  });
  got.forEach((parts, i) => assert(Buffer.concat(parts).equals(plains[i])));
});
