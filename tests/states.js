// Does a stream fare the same on an inflater with a past as on a new one?
//   node tests/states.js [--seconds=60] [--seed=1] [--bounds] [--ops='[...]']
// Random sequences of calls, right and wrong ones, go to one inflater. All that
// a caller can see must be the same on a second one that was new at the last
// `start`, and what a model says that knows the plain data. Before a stream,
// and in the middle of it, every byte that should not matter is overwritten,
// and so is every global that `start` has to set. A sequence that fails is made
// as short as possible and printed; --ops plays it again. --bounds also checks
// that a stream reads nothing that it has not written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { Inflater } from '../lib/index.js';
import { parse, assemble, expand, constants } from '../tools/wat.js';
import { CONSTANT, boundsChecked, open } from './bounds.js';
import { Bits, DISTANCES, LENGTHS, dynamicHeader, random, randomCase, reference } from './streams.js';

export const source = fs.readFileSync(new URL('../src/inflate.wat', import.meta.url), 'utf8');
const c = constants(source);

/** An inflater whose memory and globals can be read, overwritten and made new again. */
export class Opened {
  constructor(exports) {
    this.globals = exports;
    this.inflater = new Inflater(exports);
    this.memory = Buffer.from(exports.memory.buffer);
    this.names = Object.keys(exports).filter((name) => exports[name] instanceof WebAssembly.Global && name !== 'result' && name !== 'wend'); // the last is about the memory and not about a stream
    this.image = Buffer.from(this.memory);
    this.initial = this.names.map((name) => exports[name].value);
  }
  static module(wat = source) {
    const tree = parse(expand(wat));
    open(tree[0]);
    return new WebAssembly.Module(assemble(tree));
  }
  /** With so many pages more, if any. */
  static from(module, pages = 0) {
    const { exports } = new WebAssembly.Instance(module);
    if (pages) assert.equal(exports.grow(pages), 1);
    return new Opened(exports);
  }

  renew() {
    this.image.copy(this.memory);
    this.names.forEach((name, i) => { this.globals[name].value = this.initial[i]; });
    this.inflater.reset();
  }
  /** What a caller can see. */
  seen() {
    const { output, unread, consumed, produced, inputCrc, outputStart, outputEnd } = this.inflater;
    return { output, unread, numbers: [consumed, produced, inputCrc, outputEnd - outputStart, output.length] };
  }
  #fill(byte, from, to, live = []) {
    for (const [start, length] of [...live, [to, 0]].sort((a, b) => a[0] - b[0])) {
      if (start + length <= from) continue;
      if (start > from) this.memory.fill(byte, from, Math.min(start, to));
      from = Math.max(from, start + length);
    }
  }
  constantsHold() { return CONSTANT.every(([at, n]) => this.memory.compare(this.image, at, at + n, at, at + n) === 0); }
  /** All that the next `start` must not depend on: everything but constants, unread input and what the host reads. */
  spoil(byte) {
    const { ip, iend } = this.globals;
    this.#fill(byte, 0, this.memory.length, [...CONSTANT, [c.RES, 40], [ip.value, iend.value - ip.value]]);
    for (const name of this.names) if (name !== 'ip' && name !== 'iend') this.globals[name].value = typeof this.globals[name].value === 'bigint' ? BigInt(byte) * 0x0101010101010101n : byte * 0x01010101 | 0;
    this.globals.fixed.value = 0; // that 1 says the tables are intact
  }
  /** The same in the middle of a stream: scratch, what is behind the output, used input, tables of a block that is over. */
  spoilDead(byte) {
    const { ip, iend, wp, st, trial, fixed } = this.globals, at = st.value;
    const live = [[ip.value, iend.value - ip.value], [Math.max(c.WB, wp.value - c.WHIST), Math.min(wp.value - c.WB, c.WHIST)], [this.inflater.outputStart, this.inflater.output.length]];
    if (at === c.ST_CLENS) live.push([c.CLENS, 19]);
    if (at === c.ST_LENS) live.push([c.CODES, 512]);
    const inside = at >= c.ST_SYMBOL && at <= c.ST_MATCH;
    if (at === c.ST_LENS || inside) live.push([c.LENS, 316]); // the careful path looks up there how long the first of two literals is
    if (trial.value) live.push([c.SORTED, 576]);
    if (inside || fixed.value) live.push([c.LTAB, c.FLTAB - c.LTAB]);
    this.#fill(byte, c.COUNT, this.memory.length, [...CONSTANT, ...live]);
  }
}

// ---- calls ---------------------------------------------------------------------

/** Raw deflate: `plain`, then `matches` of 258 bytes from `distance` back, and `more` bytes that are not part of it. */
export function reaching(plain, distance, matches = 1, more = 0) {
  const bits = new Bits().put(0, 3).align().put(plain.length, 16).put(plain.length ^ 0xffff, 16).raw(plain).put(1, 1).put(1, 2);
  let symbol = 0, base = 1, extra = 0;
  while (base + 2 ** extra <= distance) { base += 2 ** extra; extra = Math.max(0, (++symbol >> 1) - 1); }
  while (matches--) bits.code([0xc5, 8]).code([symbol, 5]).put(distance - base, extra);
  return Buffer.concat([bits.code([0, 7]).done(), Buffer.alloc(more)]);
}
/** The same with a code of the block's own, and so much of it that lengths and distances share entries: `made` literals, one match, 2500 more. */
export function reachingJoined(made, distance, symbol) {
  const bits = new Bits(), lengths = Array(286).fill(0), [far, base, extra] = DISTANCES.map((d, i) => [i, ...d]).findLast(([, from]) => from <= distance);
  for (const used of [97, 98, 99, 100, 256, 257, 273]) lengths[used] = 3;
  lengths[284] = lengths[285] = 4;
  const [literal, back] = dynamicHeader(bits, 1, lengths, Array.from({ length: 30 }, (_, i) => (i < 2 ? 4 : 5)));
  const some = (n, step) => { for (let i = 0; i < n; i++) bits.code(literal[97 + ((i * step) >> 3) % 4]); };
  some(made, 5);
  bits.code(literal[symbol]).put(0, LENGTHS[symbol - 257][1]).code(back[far]).put(distance - base, extra);
  some(2500, 7);
  return bits.code(literal[256]).done();
}
/** One match too far for its stream, or many as far as a match can go. */
function randomReach(r) {
  if (r(3)) { const plain = r.bytes(r(r.pick([3, 40]))); return reaching(plain, 1 + plain.length + r(r.pick([1, 1, 20, 30000])), 1, r(20)); }
  const plain = Buffer.from(Uint32Array.from({ length: 8192 }, () => r(2 ** 32)).buffer);
  return reaching(plain, 32768 - r(2), 130 + r(500));
}

const cases = new Map();
/** A stream from a seed: { data, format, plain }, without `plain` if it is not sound from the first to the last byte. */
function stream(seed) {
  let made = cases.get(seed);
  if (!made) {
    const r = random(seed), { data, format } = r(10) ? randomCase(r) : { data: randomReach(r), format: 'raw' }, truth = reference(data, format), sound = truth.kind === 'done' && truth.consumed === data.length && !(format === 'gzip' && reference(data.subarray(0, -1), format).kind === 'done');
    made = { data, format, plain: sound ? truth.output : undefined };
    if (cases.size > 200) cases.clear();
    cases.set(seed, made);
  }
  return made;
}

const SIZES = [0, 1, 2, 7, 8, 9, 300, 4096, 65535, 65536, 65537, 200000];
const WRONG = {
  step: [0, -1, NaN, 1.5, Infinity, '100', null],
  push: [null, 'text', 5, [1]],
  skip: [-1, 0.5, NaN, 65537, 2 ** 32, '1'],
  start: [['lz4'], ['raw', null], ['zlib', { maxOutput: -1 }], ['gzip', { inputCrc: 2 ** 32 }], ['raw', { expectedSize: 0.5 }], ['raw', { limit: 5 }], ['zlib', { expectedSize: 2, maxOutput: 1 }]],
};

/** `n` calls as plain data. Each means something after any others, so a list of them can be thinned out. */
export function calls(r, n) {
  const size = () => r(3) ? r(r.pick([4, 40, 400, 4000, 70000])) : r.pick(SIZES);
  const list = [], calm = r(3) > 0;
  while (list.length < n) {
    const kind = r(calm ? 60 : 34);
    if (kind < 3) list.push(['start', r.pick(['reset', 'skip', 'go on', 'go on']), r(1e9), r(1e9)]);
    else if (kind === 3) list.push(['reset']);
    else if (kind === 4) list.push(['skip', size()]);
    else if (kind === 5) { const name = r.pick(Object.keys(WRONG)); list.push(['wrong', name, r(WRONG[name].length)]); }
    else if (kind === 6) list.push(['junk', size()]);
    else if (kind < 10) list.push(['spoil', r(256)]);
    else if (kind < 20) list.push(['push', size(), r(2)]);
    else if (kind < 30) list.push(['step', size()]);
    else list.push(['run', size(), size(), r(60)]); // push and step, again and again
  }
  return list;
}

const caught = (fn) => { try { return { value: fn() }; } catch (error) { return { error }; } };
const NOTHING = Buffer.alloc(0), count = { calls: 0, steps: 0, streams: 0, ends: {} };

/** Make these calls on `used` and compare. Throws at the first difference. */
export function play(list, used, twin) {
  used.renew();
  twin.renew();
  /** the model: unread input and what follows it, streams laid behind the current one, and the current one */
  let unread = NOTHING, rest = NOTHING, next = [], now, laid = 0;

  const compare = (what, left = unread) => {
    const a = used.seen(), b = twin.seen();
    assert.deepEqual(a.numbers, b.numbers, `${what}: consumed, produced, inputCrc and length of output`);
    assert(left.equals(a.unread) && left.equals(b.unread), `${what}: unread input differs`);
    assert.equal(Buffer.compare(a.output, b.output), 0, `${what}: the output differs`);
    return a;
  };
  /** the same call on both, with the same result */
  const both = (what, call) => {
    count.calls++;
    const [a, b] = [used, twin].map(({ inflater }) => caught(() => call(inflater)));
    assert.deepEqual([a.value, a.error?.name, a.error?.code, a.error?.message], [b.value, b.error?.name, b.error?.code, b.error?.message], what);
    return a;
  };
  const push = (chunk) => {
    const { value } = both('push', (i) => i.push(chunk));
    assert.equal(value, Math.min(65536 - unread.length, chunk.length), 'push took another number of bytes');
    unread = Buffer.concat([unread, chunk.subarray(0, value)]);
    return value;
  };
  const skip = (n) => { both('skip', (i) => i.skip(n)); unread = unread.subarray(n); };

  const start = (how, seed, choice) => {
    const r = random(choice), over = now?.over && !now.lost && now.at === now.data.length;
    if (how === 'go on' && over) { if (!next.length) { next.push(stream(seed)); rest = Buffer.concat([rest, next[0].data]); } }
    else if (how !== 'go on' || !unread.length) {
      if (how === 'reset') used.inflater.reset(); else used.inflater.skip(unread.length);
      unread = NOTHING;
      next = [stream(seed)];
      rest = next[0].data;
    }
    const known = how !== 'go on' || over || rest === next[0]?.data, { data, format, plain } = known ? next.shift() : { format: r.pick(['zlib', 'gzip', 'raw']), data: NOTHING };
    const n = plain?.length ?? r(5000), size = () => r.pick([undefined, undefined, undefined, n, n, n + 1, Math.max(0, n - 1), r(n + 1), 2 ** 31, 2 ** 32, Number.MAX_SAFE_INTEGER]);
    const options = { maxOutput: size(), expectedSize: r(2) ? size() : undefined, inputCrc: r.pick([false, true, 0, 0xffffffff, r(2 ** 31)]) };
    const { maxOutput = Infinity, expectedSize = -1, inputCrc } = options;
    twin.renew();
    twin.inflater.push(unread);
    if (r(4)) used.spoil(r.pick([0, 255, 1, 128, r(256)]));
    const { error } = both('start', (i) => i.start(format, options));
    now = { data, plain, format, maxOutput, expectedSize, at: 0, made: 0, keep: inputCrc !== false, crc: Number(inputCrc === true ? 0 : inputCrc), started: !error, over: false, failed: undefined, lost: !known };
    assert.equal(error?.code, expectedSize > maxOutput ? 'OUTPUT_LIMIT' : undefined);
    assert(used.constantsHold(), 'a constant table has changed');
    count.streams++;
  };

  const step = (n) => {
    const budget = n + 1, { value, error } = both('step', (i) => i.step(budget)), took = unread.length - used.inflater.unread.length;
    assert(took >= 0, 'more input than before');
    const { output, numbers: [consumed, produced, inputCrc] } = compare('step', unread.subarray(took));
    count.steps++;
    if (!now?.started) { assert.match(error?.message ?? '', /call start/); return 'stop'; }
    const most = Math.min(budget, 65536), code = error?.code;
    assert(output.length <= most && took <= most, `a step of ${budget} read ${took} and made ${output.length} bytes`);
    assert(value !== 'more' || took || output.length, 'a step without progress');
    assert(value !== 'input' || took === unread.length, 'asks for input although there is some');
    if (now.over || now.failed) {
      assert.deepEqual([value, code, output.length, took], [now.failed ? undefined : 'done', now.failed, 0, 0], 'a stream that is over goes on');
      return 'stop';
    }
    if (now.keep && took) now.crc = crc32(unread.subarray(0, took), now.crc); // Node's crc32 may forget the seed if there are no bytes
    if (now.keep) assert.equal(inputCrc, now.crc, 'inputCrc');
    if (now.plain && !now.lost) {
      const { plain, data, maxOutput, expectedSize } = now;
      assert(plain.subarray(now.made, now.made + output.length).equals(output), 'the output is wrong');
      assert.deepEqual([consumed, produced], [now.at + took, now.made + output.length]);
      if (value === 'done') assert.deepEqual([consumed, produced, maxOutput >= plain.length, expectedSize < 0 || expectedSize === plain.length], [data.length, plain.length, true, true], 'done');
      else if (value) assert(value === 'more' || consumed < data.length, 'asks for input although all is there');
      else if (code === 'OUTPUT_LIMIT') assert.deepEqual([expectedSize, produced, plain.length > maxOutput], [-1, maxOutput, true]);
      else if (code === 'SIZE_MISMATCH') assert.deepEqual([expectedSize >= 0, produced, consumed === data.length || plain.length > expectedSize], [true, Math.min(expectedSize, plain.length), true]);
      else throw error;
    }
    now.at += took;
    now.made += output.length;
    now.over = value === 'done';
    now.failed = code;
    if (value === 'done' || code) count.ends[value ?? code] = (count.ends[value ?? code] ?? 0) + 1;
    unread = unread.subarray(took);
    return value ?? 'stop';
  };

  const feed = (n, ahead) => {
    if (rest.length < n && ahead) { next.push(stream(random(++laid)(1e9))); rest = Buffer.concat([rest, next.at(-1).data]); }
    rest = rest.subarray(push(rest.subarray(0, n)));
  };
  const does = {
    start,
    step,
    push: feed,
    reset() { both('reset', (i) => i.reset()); twin.renew(); unread = NOTHING; now = undefined; },
    skip(n) { n = Math.min(n, unread.length); skip(n); if (n && now) now.lost = true; },
    /** bytes that are not part of the stream, taken out again before the decoder can see them */
    junk(n) { if (!unread.length) { push(Buffer.alloc(n, 0x55)); skip(unread.length); } },
    spoil(byte) { if (now?.started) used.spoilDead(byte); },
    run(n, budget, times) {
      for (let state = 'more'; times >= 0 && state !== 'stop' && state !== 'done'; times--) { if (state === 'input') { if (!rest.length) break; feed(n + 1, 0); } state = step(budget); used.spoilDead(times); }
    },
    wrong(name, i) {
      const value = WRONG[name][i], { error } = both(name, (inflater) => name === 'start' ? inflater.start(...value) : inflater[name](value));
      assert(error instanceof RangeError || error instanceof TypeError || (name === 'step' && !now?.started) || error?.code === 'OUTPUT_LIMIT', `${name} takes ${value}`);
      if (name === 'start') { now = undefined; twin.renew(); twin.inflater.push(unread); }
    },
  };
  list.forEach(([name, ...args], i) => {
    try { does[name](...args); compare(name); } catch (error) { error.message = `call ${i}, ${name}: ${error.message}`; throw error; }
  });
}

/** The shortest list we can find for which `fails`: calls left out, then numbers made smaller. */
export function shrink(list, fails) {
  for (let size = list.length >> 1; size; size >>= 1) for (let i = 0; i < list.length;) { const less = list.toSpliced(i, size); if (fails(less)) list = less; else i += size; }
  list.forEach((call, i) => call.forEach((value, j) => {
    if (typeof value === 'number') for (const smaller of [0, 1, 2, 10, 100, value >> 1]) if (smaller < value && fails(list.with(i, call.with(j, smaller)))) { list = list.with(i, call.with(j, smaller)); break; }
  }));
  return list;
}

/** `rounds` sequences from a seed, or until `end()`. Throws with a short list of calls if one fails. */
export async function campaign(seed, used, twin, end) {
  const r = random(seed);
  for (let round = 0; !end(round); round++) {
    if (round % 100 === 99) await new Promise((resolve) => setImmediate(resolve)); // or Node 24 keeps the memory of every inflater
    const list = calls(r, 1 + r(60)), failure = (l) => { try { play(l, used, twin); } catch (error) { return error; } }, first = failure(list);
    if (!first) continue;
    const kind = (error) => error?.message.split('\n')[0].replace(/\d+/g, ''), short = shrink(list, (l) => kind(failure(l)) === kind(first)), error = failure(short);
    error.message += `\nseed ${seed}, sequence ${round}: node tests/states.js --ops='${JSON.stringify(short)}'`;
    throw error;
  }
  return count;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;
  const seconds = Number(option('seconds', 60)), seed = Number(option('seed', 1)), ops = option('ops'), module = Opened.module();
  if (!(seconds > 0) || !Number.isInteger(seed)) throw new Error("usage: node tests/states.js [--seconds=60] [--seed=1] [--bounds] [--ops='[...]']");
  const used = process.argv.includes('--bounds') ? new Opened(boundsChecked().wasm) : Opened.from(module), until = Date.now() + seconds * 1000;
  try {
    if (ops) play(JSON.parse(ops), used, Opened.from(module));
    else await campaign(seed, used, Opened.from(module), () => Date.now() > until);
    console.log(`seed ${seed}: ${JSON.stringify(count)}, no difference`);
  } catch (error) { console.error(`${error.message}\n${error.stack}`); process.exitCode = 1; }
}
