// Fuzzing led by coverage: streams that make the decoder do something new are
// kept, changed, and tried again.
//   node tests/evolve.js [--seconds=60] [--seed=1] [--corpus=tests/corpus.txt] [--save]
// "New" is what `behaviour` below tells apart. The input is not only the stream but
// also how it is cut, the budgets of the steps, and the limit. For every input the
// verdict must be that of Node's zlib, and the sizes too; one that is kept is also
// compared byte by byte, cut in other ways, on the module as it ships.
// --save writes a small set of the inputs found that goes everywhere they went.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import zlib, { crc32 } from 'node:zlib';
import { Inflater } from '../lib/index.js';
import { check, run } from './check.js';
import { bucket, constant, mostWork, probed, probes } from './probes.js';
import { Bits, ORDER, canonical, damage, random, randomCase, randomDeflate, reference, wrap } from './streams.js';

/**
 * One input. `cuts` are used in turn, one for each push and step: how many bytes to push, and the budget. 0 is
 * for all of it. `limit` is maxOutput, or -1.
 * @typedef {{ format: 'zlib' | 'gzip' | 'raw', data: Buffer, cuts: [number, number][], limit: number, crc: boolean }} Input
 */

// ---- what an input does ------------------------------------------------------------

const { IN, IN_SIZE } = constant;
const FORMATS = ['zlib', 'gzip', 'raw'], ENOUGH = 20000, SOUND = 2.1e5, WORK = 3e5;
/**
 * Everything an input makes the module of tests/probes.js do, as numbers for `seen`: a counter and its bucket;
 * two states and their bucket; a state and a result; each counter once more if the stream is sound, because in one
 * that breaks off soon after nobody would notice a wrong turn; and how near a step came to the most work it may do,
 * so that the search climbs there too. Returns the last result of `step`, or `undefined` if the input takes more steps
 * than anybody has time for.
 */
export function behaviour(subject, { data, format, cuts, limit, crc }, seen) {
  const { inflater, exports, hits, pairs } = subject, others = new Set();
  exports.skip(IN_SIZE - exports.begin());
  exports.fixed.value = 0; // or it would matter whether the stream before used the fixed code
  subject.clear();
  exports.start(FORMATS.indexOf(format), limit < 0 ? Infinity : limit, Number(crc), 0);
  let pushes = 0, steps = 0, before = 0, been = 0, result;
  for (let at = 0; ;) {
    const budget = cuts[steps++ % cuts.length][1] || 65536;
    result = exports.step(budget);
    const work = subject.work(), share = (work - before) / mostWork(budget);
    if (share > 1) throw new Error(`${work - before} operations in a step of ${budget}`);
    others.add(2e5 + exports.state.value * 64 + result);
    if (share > 0.3) others.add(WORK + Math.floor(Math.log2(budget)) * 100 + Math.floor(share * 50));
    before = work;
    if (steps > ENOUGH) return undefined;
    const got = inflater.consumed + inflater.produced;
    if (result === 2 && got === been) throw new Error('a step without progress');
    been = got;
    if (result === 2) continue;
    if (result !== 1 || at === data.length) break;
    const room = exports.begin(), n = Math.min(cuts[pushes++ % cuts.length][0] || Infinity, room, data.length - at);
    inflater.memory.set(data.subarray(at, at += n), IN + IN_SIZE - room);
    exports.commit(n);
    before = subject.work();
  }
  exports.step(1); // once more after the end, which changes nothing
  hits.forEach((n, i) => { if (n) { seen(i * 9 + bucket(n)); if (result === 0) seen(SOUND + i); } });
  pairs.forEach((n, i) => { if (n) seen(1e5 + i * 9 + bucket(n)); });
  others.forEach(seen);
  return result;
}

/** What was done, without how often. */
export const kind = (what) => (what < 2e5 ? what - (what % 1e5) % 9 : what);
const sizeOf = ({ data, cuts }) => 20 + data.length + 4 * cuts.length;

const way = ({ cuts, limit, crc }) => {
  let pushes = 0, steps = 0;
  return { piece: () => cuts[pushes++ % cuts.length][0] || Infinity, budget: () => cuts[steps++ % cuts.length][1] || 65536, inputCrc: crc, ...(limit >= 0 && { maxOutput: limit }) };
};

const verdict = (result) => (result === 0 ? 'done' : result === 1 ? 'truncated' : 'corrupt');

/** Compare with zlib: this very input on one inflater, and then its stream on the module as it ships, cut in other ways as well. */
export function judge(input, inflater, shipped, r) {
  const { data, format, limit, crc } = input, got = run(inflater, data, format, way(input));
  // as in check.js: what follows a gzip member is another one to Node
  const expected = reference(format === 'gzip' && got.kind === 'done' ? data.subarray(0, got.consumed) : data, format), { output } = expected;
  if (got.kind === 'limit') {
    assert(got.output.length <= limit);
    if (output) assert(output.length > limit && got.output.equals(output.subarray(0, limit)), 'other output up to the limit');
  } else {
    assert.equal(got.kind, expected.kind);
    if (output) assert(got.output.equals(output) && got.consumed === expected.consumed && !(limit >= 0 && output.length > limit), 'other output, or another end');
  }
  if (crc && got.kind === 'done') assert.equal(inflater.inputCrc, crc32(data.subarray(0, got.consumed)));
  check(r, shipped, input);
}

// ---- a file of inputs -----------------------------------------------------------------

/** One line each: format, "crc" or "-", limit, cuts as push/budget, and the stream in base64, with *n for n zeros at its end if they are many. */
export const write = (inputs) => inputs.map(({ format, crc, limit, cuts, data }) => `${format} ${crc ? 'crc' : '-'} ${limit} ${cuts.map((cut) => cut.join('/')).join()} ${packed(data)}\n`).join('');
const packed = (data) => { let n = data.length; while (n && data[n - 1] === 0) n--; return data.length - n < 100 ? data.toString('base64') : `${data.toString('base64', 0, n)}*${data.length - n}`; };
/** @returns {Input[]} */
export const read = (text) => text.split('\n').filter(Boolean).map((line) => {
  const [format, crc, limit, cuts, stream] = line.split(' '), [data, zeros = 0] = stream.split('*');
  return { format: /** @type {'raw'} */ (format), crc: crc === 'crc', limit: Number(limit), cuts: /** @type {any} */ (cuts.split(',').map((cut) => cut.split('/').map(Number))), data: Buffer.concat([Buffer.from(data, 'base64'), Buffer.alloc(Number(zeros))]) };
});

// ---- mutation ---------------------------------------------------------------------------

const bitsOf = (data, from = 0, to = data.length * 8) => { const out = []; for (let i = from; i < to; i++) out.push((data[i >> 3] >> (i & 7)) & 1); return out; };
const bytesOf = (bits) => { const data = Buffer.alloc(Math.ceil(bits.length / 8)); bits.forEach((bit, i) => { data[i >> 3] |= bit << (i & 7); }); return data; };

/** Where the blocks of a raw deflate stream are, as far as they make sense: [first bit, bit after the last, type]. */
export function blocks(data) {
  const found = [], end = data.length * 8;
  let at = 0;
  const take = (n) => { let v = 0; for (let i = 0; i < n; i++, at++) v += ((data[at >> 3] >> (at & 7)) & 1) * 2 ** i; return v; };
  const decoder = (lengths) => {
    const symbols = new Map();
    canonical(lengths).forEach(([value, length], symbol) => symbols.set(value + 2 ** length, symbol));
    return () => { for (let code = 1, n = 0; n < 15 && at < end; n++) { code = code * 2 + take(1); if (symbols.has(code)) return symbols.get(code); } return -1; };
  };
  for (let last = 0; !last && at + 3 <= end;) {
    const from = at;
    last = take(1);
    const type = take(2);
    if (type === 3) break;
    if (type === 0) {
      at = Math.ceil(at / 8) * 8;
      at += 32 + take(16) * 8 - 16;
      if (at > end) break;
    } else {
      let lengths = [...Array(144).fill(8), ...Array(112).fill(9), ...Array(24).fill(7), ...Array(8).fill(8)], far = Array(32).fill(5);
      if (type === 2) {
        const literals = take(5) + 257, distances = take(5) + 1, count = take(4) + 4, small = Array(19).fill(0);
        for (let i = 0; i < count; i++) small[ORDER[i]] = take(3);
        const next = decoder(small), all = [];
        while (all.length < literals + distances) {
          const symbol = next();
          if (symbol < 0) return found;
          if (symbol < 16) all.push(symbol); else all.push(...Array(symbol === 16 ? 3 + take(2) : symbol === 17 ? 3 + take(3) : 11 + take(7)).fill(symbol === 16 ? all.at(-1) ?? 0 : 0));
        }
        [lengths, far] = [all.slice(0, literals), all.slice(literals)];
      }
      const literal = decoder(lengths), distance = decoder(far);
      for (let symbol; (symbol = literal()) !== 256;) {
        if (symbol < 0) return found;
        if (symbol < 257) continue;
        take(symbol < 265 || symbol === 285 ? 0 : (symbol - 261) >> 2);
        const d = distance();
        if (d < 0) return found;
        take(d < 4 ? 0 : (d - 2) >> 1);
      }
    }
    found.push([from, at, type]);
  }
  return found;
}

const HEADER = { zlib: 2, gzip: 10, raw: 0 }, TRAILER = { zlib: 4, gzip: 8, raw: 0 };
/** The deflate data in there, if the header is a plain one. */
const inner = ({ data, format }) => data.subarray(HEADER[format], Math.max(HEADER[format], data.length - TRAILER[format]));
/** Wrap it again, with checks that are right if the stream is sound. */
function rewrap(format, deflate, r) {
  if (format === 'raw') return deflate;
  const ref = reference(deflate, 'raw'), parts = r(3) ? {} : { text: r(2) === 0, headerCrc: r(2) === 0, extra: r(2) ? r.bytes(r(20)) : undefined, name: r(2) ? Buffer.alloc(r(9), 65) : undefined, comment: r(3) ? undefined : Buffer.alloc(r(9), 66) };
  return wrap[format](ref.kind === 'done' ? deflate.subarray(0, ref.consumed) : deflate, ref.output ?? Buffer.alloc(0), parts);
}

/** Put blocks of one or two streams together in another order. Stored ones are aligned anew. */
function shuffle(r, a, b) {
  const genes = [a, b].flatMap((data) => blocks(data).map((block) => ({ data, block }))), bits = new Bits();
  if (!genes.length) return a;
  const some = Array.from({ length: 1 + r(5) }, () => r.pick(genes));
  some.forEach(({ data, block: [from, to, type] }, i) => {
    bits.put(i === some.length - 1 && r(20) ? 1 : 0, 1).put(type, 2);
    if (type === 0) bits.raw(data.subarray(Math.ceil((from + 3) / 8), to / 8)); else for (const bit of bitsOf(data, from + 3, to)) bits.put(bit, 1);
  });
  return bits.done();
}

/** 33 KiB of output from a few bytes, and as much input as the wider table asks for: with both, $fastw and $fastl take over from $fast. */
const FRONT = zlib.deflateRawSync(Buffer.alloc(33 << 10, 'in front of it'), { level: 9, finishFlush: zlib.constants.Z_SYNC_FLUSH }), BEHIND = Buffer.alloc(constant.PLENTY + 50);

const SIZES = [0, 1, 2, 3, 7, 8, 9, 15, 16, 17, 31, 32, 64, 100, 257, 258, 300, 384, 511, 512, 515, 516, 517, 1024, 1025, 2048, 4096, 8192, 32768, 65535];
/** @param {any} r @param {Input} input @param {Input} other @returns {Input} */
function mutate(r, input, other) {
  let { format, data, cuts, limit, crc } = input;
  for (let n = 1 + r(3); n; n--) {
    const at = r(4) ? r(data.length * 8 + 1) : r(Math.min(data.length * 8, 200) + 1);
    switch (r(18)) {
      case 0: case 1: if (at < data.length * 8) { data = Buffer.from(data); data[at >> 3] ^= 1 << (at & 7); } break;
      case 2: { const bits = bitsOf(data); bits.splice(at, 0, ...Array.from({ length: 1 + r(12) }, () => r(2))); data = bytesOf(bits); break; }
      case 3: { const bits = bitsOf(data); bits.splice(at, 1 + r(12)); data = bytesOf(bits); break; }
      case 4: { const bits = bitsOf(data), n = 1 + r(60); bits.splice(at, 0, ...Array(1 + r(r(4) ? 4 : 200)).fill(bits.slice(at, at + n)).flat()); data = bytesOf(bits); break; } // say it again
      case 5: { const bits = bitsOf(other.data), from = r(bits.length + 1); data = bytesOf([...bitsOf(data, 0, at), ...bits.slice(from, from + 1 + r(400)), ...(r(2) ? bitsOf(data, at) : [])]); break; }
      case 6: data = data.subarray(0, at >> 3); break;
      case 7: data = damage(r, data); break;
      case 8: case 9: data = rewrap(format, shuffle(r, inner(input), inner(r(2) ? other : input)), r); break;
      case 10: { const to = r.pick(['zlib', 'gzip', 'raw']); data = rewrap(to, inner({ data, format }), r); format = to; break; }
      case 11: case 12: cuts = cuts.length > 1 && r(3) === 0 ? cuts.slice(1) : [...cuts.slice(0, 5), [r.pick(SIZES), r.pick(SIZES)]]; break;
      case 13: cuts = [[r(3) ? 0 : r.pick(SIZES), r(3) ? r.pick(SIZES) : r(3000)]]; break;
      case 14: limit = r(2) ? -1 : r.pick(SIZES); break;
      case 15: data = rewrap(format, Buffer.concat([FRONT, inner({ data, format })]), r); break;
      case 16: data = Buffer.concat([data, BEHIND]); break;
      default: crc = r(2) === 0;
    }
  }
  return { format, data, cuts, limit, crc };
}

// ---- the search ---------------------------------------------------------------------------

const LARGEST = 3000 + BEHIND.length; // bytes of input: small ones are fast, and can do nearly everything

/** @param {Input[]} start */
export async function evolve({ seed, seconds, start, log = () => {} }) {
  const r = random(seed), shipped = new Inflater(), subject = probed(), known = new Set(), smallest = new Map();
  /** @type {{ input: Input, tries: number }[]} */ const corpus = [];
  const tryIt = (input) => {
    if (input.data.length > LARGEST) return false;
    const does = [], size = sizeOf(input);
    try {
      const result = behaviour(subject, input, (what) => does.push(what)), { consumed, produced } = subject.inflater;
      if (result === undefined) return false;
      if (input.limit < 0) {
        const expected = reference(result === 0 ? input.data.subarray(0, consumed) : input.data, input.format);
        assert.equal(verdict(result), expected.kind);
        if (expected.output) assert.deepEqual([consumed, produced], [expected.consumed, expected.output.length]);
      }
      const news = does.filter((what) => !known.has(what)), smaller = does.map(kind).filter((what) => what < WORK && !(size > (smallest.get(what) ?? Infinity) * 0.9));
      if (!news.length && !smaller.length) return false;
      if (news.length) judge(input, subject.inflater, shipped, random(1));
      news.forEach((what) => known.add(what));
      smaller.forEach((what) => smallest.set(what, size));
    } catch (error) { console.error(`This input: ${write([input])}`); throw error; }
    corpus.push({ input, tries: 0 });
    return true;
  };
  start.forEach(tryIt);
  let tries = start.length, next = Date.now() + 1000;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; tries++) {
    if (!corpus.length || r(20) === 0) tryIt({ ...(r(4) ? randomCase(r) : { format: 'raw', data: randomDeflate(r) }), cuts: [[0, 0]], limit: -1, crc: false });
    else {
      // the better of two: fewer tries so far, and small
      const cost = (one) => (one.tries + 1) * (200 + one.input.data.length), [a, b] = [r.pick(corpus), r.pick(corpus)], parent = cost(a) < cost(b) ? a : b;
      parent.tries++;
      if (tryIt(mutate(r, parent.input, r.pick(corpus).input))) parent.tries = 0;
    }
    if (Date.now() > next) { next += 10000; log(tries, corpus.length, known.size); }
    if (tries % 100 === 0) await new Promise((done) => setImmediate(done)); // or Node keeps the memory of every zlib stream
  }
  return { inputs: corpus.map(({ input }) => input), tries, known };
}

/** A small set of inputs that do together what all of them do, however often: always the one that adds most for its size. */
export function minimise(inputs) {
  const subject = probed(), left = new Set(), chosen = [];
  let all = inputs.map((input) => {
    const does = new Set();
    behaviour(subject, input, (what) => { if (what < WORK) does.add(kind(what)); });
    does.forEach((what) => left.add(what));
    return { input, does: [...does] };
  });
  while (left.size) {
    all = all.map(({ input, does }) => ({ input, does: does.filter((what) => left.has(what)) })).filter(({ does }) => does.length);
    const worth = ({ does, input }) => does.length / sizeOf(input), best = all.reduce((a, b) => (worth(b) > worth(a) ? b : a));
    best.does.forEach((what) => left.delete(what));
    chosen.push(best.input);
  }
  return chosen;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;
  const seconds = Number(option('seconds', 60)), seed = Number(option('seed', 1)), file = option('corpus', fileURLToPath(new URL('corpus.txt', import.meta.url)));
  if (!(seconds > 0) || !Number.isInteger(seed)) throw new Error('usage: node tests/evolve.js [--seconds=60] [--seed=1] [--corpus=file] [--save]');
  const { inputs, tries, known } = await evolve({ seed, seconds, start: fs.existsSync(file) ? read(fs.readFileSync(file, 'utf8')) : [], log: (...n) => console.log('%d tries, %d inputs kept, %d behaviours', ...n) });
  const taken = [...new Set([...known].filter((what) => what < 1e5).map((what) => Math.floor(what / 9)))], of = (near) => `${taken.filter((i) => probes[i].near === near).length} of ${probes.filter((probe) => probe.near === near).length}`;
  console.log(`seed ${seed}: ${tries} tries, ${[...known].filter((what) => what < WORK).length} behaviours, ${of(false)} paths, ${of(true)} close calls, no difference from zlib ${process.versions.zlib}`);
  if (process.argv.includes('--save')) { const few = minimise(inputs); fs.writeFileSync(file, write(few)); console.log(`${few.length} inputs, ${write(few).length} bytes in ${file}`); }
}
