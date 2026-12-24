// One life of a stream, at random: who writes what and how, who reads, who
// gives up when. What must come of it follows from what the step API makes of
// the same bytes, and from what lib/index.d.ts promises of the streams.
import assert from 'node:assert/strict';
import { Inflater, InflateError, crc32, gunzipStream, inflateStream, inflateSync } from '../lib/index.js';
import { run } from './check.js';
import { compress, random, randomCase, randomPlain } from './streams.js';

const none = Buffer.alloc(0), bomb = compress(random(1), Buffer.alloc(5e6, 'a bomb, or nearly '), 'raw');
// streams to tell inflaters apart by, as many as are kept idle
const apart = Array.from({ length: 16 }, (_, i) => { const plain = Buffer.alloc(70000, `${i} `); return { plain, data: compress(random(2), plain, 'zlib') }; });
const sum = (list) => list.reduce((a, b) => a + b, 0);
// Not so in workerd without its flag typescript_implemented_streams: there a writer that lets go takes the writes with it that still wait, and
// `pipeTo` heeds no signal while it waits for its source. What nobody passes on, no stream can be asked for.
const sound = await (async () => {
  let writes = 0;
  const writer = new WritableStream({ write: () => { writes++; return null; } }).getWriter();
  for (let i = 0; i < 2; i++) writer.write(i).catch(() => {});
  writer.releaseLock();
  for (let i = 0; i < 50; i++) await null;
  return writes === 2;
})();
export const turn = () => new Promise((resolve) => setImmediate(resolve));

// ---- what must come out ------------------------------------------------------

/** A .gz file as `run` would report it: members one after the other, with zeros between them. */
function runFile(inflater, data, { maxOutput = Infinity }) {
  let at = 0, produced = 0;
  const parts = [];
  while (at < data.length || !parts.length) {
    const got = run(inflater, data.subarray(at), 'gzip', { maxOutput: maxOutput - produced });
    parts.push(got.output);
    produced += got.output.length;
    if (got.kind !== 'done') return { ...got, output: Buffer.concat(parts) };
    at += got.consumed;
    while (data[at] === 0) at++;
    if (at < data.length && data[at] !== 0x1f) return { kind: 'corrupt', code: 'TRAILING_DATA', output: Buffer.concat(parts) };
  }
  return { kind: 'done', consumed: at, output: Buffer.concat(parts) };
}

/** What to inflate, how it is cut, and what comes of it: { input, open, trailing, fate(n) }, where `fate` is that of the first n bytes. */
function subject(r, inflater) {
  const file = r(3) === 0, options = {};
  let { data, format } = randomCase(r);
  if (file) data = Buffer.concat(Array.from({ length: 1 + r(4) }, () => [r(9) ? compress(r, randomPlain(r, r(9) ? 500 : 200000), 'gzip') : data, Buffer.alloc(r(2) && r(600))]).flat());
  else if (r(12) === 0) [format, data] = ['raw', bomb];
  const whole = file ? runFile(inflater, data, {}) : run(inflater, data, format), size = whole.output.length;
  if (r(5) === 0) options.maxOutput = Math.max(0, size - 2 + r(4));
  if (r(5) === 0) options.maxOutput = r(size + 1);
  if (!file && r(6) === 0) options.expectedSize = Math.max(0, size - 1 + r(3));
  if (!file && (options.expectedSize ?? 0) > (options.maxOutput ?? Infinity)) delete options.maxOutput; // refused before the first byte; tests/streams.test.js has it
  if (r(4) === 0) data = data.subarray(0, r(data.length + 1));
  const trailing = !file && r(2) === 0, after = r(3) && !trailing ? none : r.bytes(r.pick([1, 50, 3000, 70000]));
  if (whole.kind === 'done' && data.length > whole.consumed) data = data.subarray(0, whole.consumed);
  const input = Buffer.concat([data, whole.kind === 'done' && data.length === whole.consumed ? after : none]);
  const fate = (n) => {
    const got = file ? runFile(inflater, input.subarray(0, n), options) : run(inflater, input.subarray(0, n), format, options);
    return got.kind === 'done' && !file && !trailing && n > got.consumed ? { ...got, kind: 'corrupt', code: 'TRAILING_DATA' } : got;
  };
  return { input, trailing, fate, file, open: (onTrailing) => (file ? gunzipStream(options) : inflateStream(format, onTrailing ? { ...options, onTrailing } : options)) };
}

function cut(r, data) {
  const pieces = [], most = r.pick([1, 10, 1000, 65536, 65537, 1e6]);
  if (data.length / most > 60) return [data.subarray(0, 40), ...(r(2) ? [none] : []), data.subarray(40)];
  for (let at = 0; at < data.length;) { if (r(12) === 0) pieces.push(none); pieces.push(data.subarray(at, at += 1 + r(most))); }
  return pieces;
}

class Odd extends Uint8Array { constructor(size) { super(typeof size === 'number' ? size : 3); } static get [Symbol.species]() { return Uint16Array; } }

/** The same bytes as one of the many things a chunk can be, and a way to ruin them once the write has settled. */
function wrap(r, data) {
  const n = data.length, at = r(20), roomy = (buffer) => { const all = new Uint8Array(buffer); all.set(data, at); return all.subarray(at, at + n); };
  const own = () => { const copy = new Uint8Array(n); copy.set(data); return copy; };
  const chunk = [
    own, () => Buffer.from(data), () => roomy(Buffer.alloc(n + 40, 1).buffer.slice(0, n + 40)), () => own().buffer,
    () => { const copy = new Odd(n); copy.set(data); return copy; },
    () => new DataView(roomy(new ArrayBuffer(n + 40)).buffer, at, n), () => roomy(new SharedArrayBuffer(n + 40)),
    () => (n % 2 ? own() : new Int16Array(own().buffer)), () => { const all = new Uint8Array(new ArrayBuffer(n, { maxByteLength: n + 9 })); all.set(data); return all; },
  ][r(9)]();
  const bytes = ArrayBuffer.isView(chunk) ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : new Uint8Array(chunk);
  const detach = r(3) === 0 && !(bytes.buffer instanceof SharedArrayBuffer) && bytes.byteLength === bytes.buffer.byteLength;
  return { chunk, ruin: () => { if (detach) bytes.buffer.transfer?.(); else bytes.fill(0xee); } };
}

// ---- the life ------------------------------------------------------------------

/** Somebody else, who uses the same pool of inflaters meanwhile. */
const other = randomPlain(random(5), 3000), packed = compress(random(5), other, 'zlib'), check32 = crc32(other);
function interfere(r) {
  if (r(2)) assert.equal(crc32(other), check32);
  else assert(other.equals(inflateSync(packed, 'zlib').output), 'the output of inflateSync is wrong');
}
async function pause(r) {
  const kind = r(8);
  if (kind < 3) return;
  if (kind < 6) for (let i = r(12); i > 0; i--) await null;
  else await turn();
  if (r(4) === 0) interfere(r);
}

/**
 * Runs one life and checks it. Resolves to a word for how it ended. Whatever
 * the actors do, in the end somebody has read to the end or cancelled, so
 * everything must settle: a promise that does not is a failure.
 */
export async function life(seed) {
  const r = random(seed), dice = Array.from({ length: 4 }, () => random(r(2 ** 31)));
  const inflater = new Inflater(), { input, trailing, fate, open, file } = subject(r, inflater), pieces = cut(r, input);
  const whole = fate(input.length), given = []; // the errors that somebody brought about
  let first = null;                             // a broken promise that an actor ran into

  // ---- everything that is promised, and what became of it
  const promises = [];
  let steps = 0;
  const track = (name, promise, more = {}) => {
    const p = { name, state: 'pending', ...more };
    promises.push(p);
    promise.then((value) => { p.state = 'fulfilled'; p.value = value; }, (error) => { p.state = 'rejected'; p.error = error; }).finally(() => { steps++; p.settled?.(p); });
    return promise;
  };

  // ---- what follows the stream
  const sink = trailing ? r.pick(['plain', 'plain', 'async', 'slow', 'throws', 'rejects', 'cancels', 'writes', 'never']) : 'absent', got = [], refusal = new Error('no room');
  let busy = 0, allowed = r(4), refused = false, stuck = false, wrote = false;
  const onTrailing = (bytes) => {
    assert.equal(busy, 0, 'onTrailing is called while it is still at work');
    assert(bytes.constructor === Uint8Array && bytes.length > 0 && bytes.buffer.byteLength === bytes.length, 'trailing data is not a buffer of its own');
    got.push({ bytes, copy: Buffer.from(bytes) });
    if (sink === 'cancels') cancel(new Error('cancelled in onTrailing'));
    if (sink === 'writes' && !wrote) { wrote = true; if (writer) track('late write', writer.write(new Uint8Array(0))); }
    if (sink === 'plain' || sink === 'cancels' || sink === 'writes' || (allowed-- > 0 && sink !== 'async' && sink !== 'slow')) return undefined;
    if (sink === 'throws' || sink === 'rejects') { refused = true; if (sink === 'throws') throw refusal; return Promise.reject(refusal); }
    if (sink === 'never') { stuck = true; return new Promise(() => {}); }
    busy++;
    return (async () => { if (sink === 'slow') await turn(); await pause(dice[3]); busy--; })();
  };
  const stream = open(trailing ? onTrailing : undefined);
  track('result', stream.result);

  // ---- the writer
  const byPipe = r(5) === 0, badAt = r(15) ? -1 : r(pieces.length + 1), abortAt = r(6) ? -1 : r(pieces.length + 2);
  const stall = abortAt >= 0 && !byPipe && r(2) === 0; // the reader reads no more until `abort` is over, which must not wait for it
  let writer, brokenOff = false, over;
  const gone = new Promise((resolve) => { over = resolve; });
  const giveUp = (error) => { given.push(error); return error; };
  const written = [];
  async function write() {
    const d = dice[0], patient = !stall && d(3) > 0;
    writer = stream.writable.getWriter();
    track('writer.closed', writer.closed);
    const abort = () => {
      brokenOff = true;
      const reason = d(3) ? giveUp(new Error('aborted')) : undefined;
      if (!reason) given.push('AbortError');
      return track('abort', writer.abort(reason)).finally(over);
    };
    for (let i = 0; i <= pieces.length; i++) {
      await pause(d);
      if (i === abortAt) { await abort().catch(() => {}); return; }
      if (i === badAt) { given.push('TypeError'); track('bad write', writer.write(d.pick(['text', null, undefined, 5, {}, [1, 2]]))); }
      if (i === pieces.length) break;
      const { chunk, ruin } = wrap(d, pieces[i]), upTo = sum(pieces.slice(0, i + 1).map((p) => p.length));
      const writing = track('write', writer.write(chunk), { upTo, settled: (p) => { Object.assign(p, { received, asked }); ruin(); } });
      written.push(promises.at(-1));
      if (patient) await Promise.race([writing.catch(() => {}), new Promise((resolve) => { stop.push(resolve); })]);
      if (d(9) === 0 && (sound || written.slice(0, -1).every((p) => p.state !== 'pending'))) { writer.releaseLock(); promises.at(-1).released = true; writer = stream.writable.getWriter(); track('writer.closed', writer.closed); }
    }
    const closing = track('close', writer.close());
    if (abortAt > pieces.length) await abort().catch(() => {}); else await Promise.race([closing.catch(() => {}), new Promise((resolve) => { stop.push(resolve); })]);
  }
  const stop = []; // lets the actors go when nothing more can come

  function pipe() {
    const d = dice[0], control = new AbortController();
    let at = 0;
    const from = new ReadableStream({ async pull(c) {
      await pause(d);
      if (at === abortAt) { brokenOff = true; if (d(2) && sound) { control.abort(giveUp(new Error('signal'))); return; } c.error(giveUp(new Error('source'))); return; }
      if (at < pieces.length) c.enqueue(wrap(d, pieces[at++]).chunk); else c.close();
    } }, { highWaterMark: d(3) });
    track('pipeTo', from.pipeTo(stream.writable, { signal: control.signal }));
  }

  // ---- the reader
  let received = 0, asked = 0, ended, left = false, reader;
  const parts = [], how = r.pick(['read', 'read', 'read', 'burst', 'iterate', 'tee', 'sink']), leaveAt = r(5) ? -1 : r(12);
  const take = (chunk, keep = false) => {
    assert(chunk.constructor === Uint8Array && chunk.length > 0 && chunk.length <= 65536 && chunk.byteOffset === 0 && chunk.buffer.byteLength === chunk.length, 'an output chunk is not a buffer of its own of at most 64 KiB');
    parts.push(Buffer.from(chunk));
    received += chunk.length;
    if (!keep) chunk.fill(0xdd); // it is ours
  };
  function cancel(reason) {
    if (left || !reader) return undefined;
    left = true;
    given.push(reason ?? 'AbortError');
    return track('cancel', reader.cancel(reason)).catch(() => {});
  }
  async function read() {
    const d = dice[1];
    for (let i = d(4); i > 0; i--) await pause(d);
    if (how === 'iterate') {
      let n = 0;
      for await (const chunk of stream.readable) { take(chunk); await pause(d); if (n++ === leaveAt) { left = true; given.push('AbortError'); break; } }
      ended = !left;
      return;
    }
    if (how === 'sink') {
      let n = 0;
      const into = new WritableStream({ async write(chunk) { await pause(d); take(chunk); if (n++ === leaveAt) { left = true; throw giveUp(new Error('sink is full')); } } });
      await track('sink', stream.readable.pipeTo(into));
      ended = true;
      return;
    }
    let from = stream.readable;
    if (how === 'tee') {
      const [a, b] = from.tee(), size = async (s) => { let n = 0; for await (const chunk of s) { n += chunk.length; await pause(dice[2]); if (leaveAt >= 0) break; } return n; };
      from = a;
      track('branch', size(b));
    }
    reader = from.getReader();
    track('reader.closed', reader.closed);
    for (let n = 0; !ended; n++) {
      if (n === leaveAt && how !== 'tee') { await cancel(d(2) ? new Error('cancelled') : undefined); if (d(2)) return; }
      if (stall && n === 1) await gone;
      const reads = Array.from({ length: how === 'burst' ? 1 + d(4) : 1 }, () => { asked++; return track('read', reader.read()); });
      if (how === 'read' && d(20) === 0 && !left) { // lets go with a read under way: what it would have got must not be lost
        reader.releaseLock();
        promises.at(-1).released = true;
        const [{ value }] = await Promise.allSettled(reads);
        if (value?.done) ended = true; else if (value) take(value.value); // it was there before
        reader = from.getReader();
        track('reader.closed', reader.closed);
        continue;
      }
      for (const { value } of await Promise.allSettled(reads)) {
        if (!value || value.done) ended = true; // `promises` knows why
        else { assert(!ended, 'output after the end'); take(value.value, how === 'tee'); }
      }
      await pause(d);
    }
  }

  // ---- until nothing happens any more
  const actors = [byPipe ? pipe() : write(), read()].map((actor) => { const a = { done: false }; Promise.resolve(actor).then(() => { a.done = true; }, (error) => { a.done = true; a.error = error; if (error?.code === 'ERR_ASSERTION') first ??= error; }); return a; });
  const waiting = () => promises.filter((p) => p.state === 'pending');
  for (let idle = 0, before = -1; idle < 40 && !first; idle = steps + received === before ? idle + 1 : 0) {
    before = steps + received;
    if (!waiting().length && actors.every((a) => a.done)) break;
    await turn();
    if (idle > 20) await new Promise((resolve) => setTimeout(resolve, 1)); // for those that wait for a timer
    if (idle === 39 && stuck) stop.forEach((resolve) => resolve());
  }
  if (first) throw first;

  // ---- what came of it
  const all = Buffer.concat(parts), result = promises[0], hung = waiting().filter((p) => !(stuck && ['write', 'late write', 'close', 'writer.closed', 'abort', 'bad write', 'pipeTo'].includes(p.name)));
  assert.deepEqual(hung.map((p) => p.name), [], 'these never settle');
  assert(all.equals(whole.output.subarray(0, all.length)), 'the output is wrong');
  assert(Buffer.concat(got.map((g) => g.copy)).equals(input.subarray(whole.consumed).subarray(0, sum(got.map((g) => g.copy.length)))), 'the trailing data is wrong');
  for (const { bytes, copy } of got) assert(copy.equals(bytes), 'trailing data changed after it was handed over');

  if (result.state === 'fulfilled') {
    assert.equal(whole.kind, 'done', `it ends well, but should be ${whole.code}`);
    assert.deepEqual(result.value, { consumed: whole.consumed, produced: whole.output.length });
    if (how !== 'sink' && !(how === 'tee' && left)) assert.equal(all.length, whole.output.length, 'the end came before all of the output');
  } else {
    const { error } = result, natural = error instanceof InflateError;
    if (natural) {
      assert.equal(error.code, whole.code);
      assert(whole.kind !== 'done');
      if (!left && how !== 'tee') assert.equal(all.length, whole.output.length, 'the error came before all of the output');
    } else assert(given.some((g) => g === error || g === error.name || (how === 'tee' && (error.errors ?? error).includes?.(g))), `an error from nowhere: ${error?.stack ?? error}`);
  }
  // `onTrailing` is called when the stream is over, so nothing that happens then or later can spoil it
  if (got.length) assert.equal(result.state, 'fulfilled', `onTrailing was called, and yet the result is ${result.error?.stack ?? result.error}`);
  // nothing that nobody did
  if (!given.length) assert.equal(result.error?.code, whole.code);
  if (!given.length && sink !== 'throws' && sink !== 'rejects' && sink !== 'never') {
    if (whole.kind === 'done') { for (const p of promises) if (!p.released && !/closed|late/.test(p.name)) assert.equal(p.state, 'fulfilled', `${p.name}: ${p.error?.stack}`); }
    if (whole.kind === 'done' && trailing) assert.equal(sum(got.map((g) => g.copy.length)), input.length - whole.consumed, 'trailing data is missing');
  }
  // one error for all
  for (const p of promises) {
    if (p.state !== 'rejected' || p === result || p.error === result.error || p.error === refusal || p.released) continue;
    const ok = p.error instanceof TypeError || given.some((g) => g === p.error || g === p.error?.name || (g === 'AbortError' && p.error === undefined)); // the platform passes on that there was no reason
    assert(ok && (given.length || /close|late/.test(p.name)), `${p.name} fails with another error: ${p.error?.stack}`);
  }
  if (refused && !(byPipe && given.length)) assert(promises.some((p) => p.error === refusal), 'the error of onTrailing is lost');
  if (promises.some((p) => p.name === 'close' && p.state === 'fulfilled')) assert.equal(result.state, 'fulfilled', '`close` succeeds and the stream does not');
  // a write is done when its chunk is, not sooner; and the bad one fails
  const bad = whole.kind === 'done' || whole.code === 'TRUNCATED' ? Infinity : firstBad(fate, written.map((p) => p.upTo));
  written.forEach((p, i) => {
    if (p.state === 'fulfilled') {
      assert(i < bad, 'the write of a bad chunk succeeds');
      if ((how !== 'read' && how !== 'burst') || i % 5) return;
      const { kind, output } = fate(p.upTo);
      if (how === 'read') assert(p.received >= output.length, 'a write settles before its output is read');
      if (kind === 'truncated') assert(p.asked > output.length / 65536, 'a write settles though nobody reads');
    } else if (!given.length && i < bad && !stuck && p.error !== refusal && !p.released) assert.fail(`the write before a bad chunk fails: ${p.error?.stack}`);
  });
  return result.state === 'fulfilled' ? (brokenOff || left ? 'done, then given up' : 'done') : result.error instanceof InflateError ? result.error.code : 'given up';
}

/** The first piece after which the stream cannot be sound any more. */
function firstBad(fate, ends) {
  let low = 0, high = ends.length;
  while (low < high) { const mid = (low + high) >> 1; if (['TRUNCATED', undefined].includes(fate(ends[mid]).code)) low = mid + 1; else high = mid; }
  return low;
}

/** `n` lives at once, on the same few inflaters. Then 16 must be idle again, and be 16 different ones. */
export async function lives(seed, n, count = {}) {
  const { Instance } = WebAssembly, unhandled = [], notice = (error) => unhandled.push(error);
  process.on?.('unhandledRejection', notice); // missing in workerd with an early compatibility date
  try {
    const many = await Promise.allSettled(Array.from({ length: n }, (_, i) => life(seed * 1000 + i)));
    many.forEach(({ reason, value }, i) => { if (reason) throw new Error(`group ${seed} (${n} at once), life ${seed * 1000 + i}: ${reason.message}`, { cause: reason }); count[value] = (count[value] ?? 0) + 1; });
    await turn();
    assert.deepEqual(unhandled, [], 'rejections that nobody could handle');
    let made = 0;
    const all = async () => {
      const streams = apart.map(({ data }) => { const { writable, readable } = inflateStream('zlib'), reader = readable.getReader(); return { data, writer: writable.getWriter(), reader, first: reader.read() }; });
      await Promise.all(streams.map(({ data, writer }) => writer.write(data.subarray(0, 1)))); // now each has an inflater
      return Promise.all(streams.map(async ({ data, writer, reader, first }) => {
        writer.write(data.subarray(1)).then(() => writer.close());
        const parts = [];
        for (let next = await first; !next.done; next = await reader.read()) { parts.push(next.value); await turn(); }
        return Buffer.concat(parts);
      }));
    };
    if (n < 16) await all();
    WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); made++; } };
    const outputs = await all();
    assert.equal(made, 0, `after ${n} streams ${16 - made} inflaters are idle`);
    outputs.forEach((o, i) => assert(o.equals(apart[i].plain), 'two streams share an inflater'));
  } finally { WebAssembly.Instance = Instance; process.off?.('unhandledRejection', notice); }
  return count;
}
