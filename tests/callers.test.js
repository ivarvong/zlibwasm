// Callers that are careless or mean: odd views, options that are more than
// plain objects, calls from inside a call, streams that nobody finishes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Duplex, Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { InflateError, Inflater, adler32, crc32, gunzipStream, gunzipSync, inflateStream, inflateSync } from '../lib/index.js';
import { turn } from './lives.js';
import { random } from './streams.js';

const r = random(8), text = Buffer.from('hello, hello, hello'), packed = zlib.deflateSync(text), file = zlib.gzipSync(text);
const large = r.bytes(200000), stored = zlib.deflateSync(large), F = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
const same = (a, b) => assert(Buffer.from(a).equals(b), `the bytes differ (${a.length} and ${b.length} of them)`);
const failsWith = (code) => (error) => error instanceof InflateError && error.code === code;
/** Fails instead of hanging the whole run. */
const soon = (promise) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('still pending')), 30000); })]).finally(() => clearTimeout(timer)); };
const drain = async (readable) => { const parts = []; for await (const chunk of readable) parts.push(chunk); return Buffer.concat(parts); };
/** Writes these chunks one after the other, closes, and returns what came out. */
async function through(stream, chunks, settled = () => {}) {
  const writer = stream.writable.getWriter(), reading = drain(stream.readable);
  reading.catch(() => {});
  writer.closed.catch(() => {});
  try { for (const chunk of chunks) { await writer.write(chunk); settled(chunk); } await writer.close(); } catch { /* the reader hears of it as well */ }
  return soon(reading);
}

/** How many inflaters are made while `fn` runs. 16 are idle before. */
async function instances(fn) {
  const { Instance } = WebAssembly, memories = [];
  await (await busy())(); // now 16 are idle
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); memories.push(new WeakRef(this.exports.memory)); } };
  try { await fn(); } finally { WebAssembly.Instance = Instance; }
  return memories;
}

test('every kind of view of the same bytes is the same', async () => {
  class Text extends Uint8Array { constructor(from) { super(typeof from === 'string' ? Buffer.from(from) : from); } } // `subarray` calls this with a buffer
  class Species extends Uint8Array { static get [Symbol.species]() { return Uint16Array; } }
  class Liar extends Uint8Array { get length() { return 3; } subarray() { return [1, 2]; } slice() { return this; } }
  const at = (buffer, make = (b, from, n) => new Uint8Array(b, from, n)) => { new Uint8Array(buffer).set(stored, 8); return make(buffer, 8, stored.length); }, size = Math.ceil((stored.length + 16) / 65536) * 65536;
  const views = {
    'a Buffer': Buffer.from(stored), 'a subclass with a constructor of its own': new Text(stored), 'a species': new Species(stored), 'overridden methods': new Liar(stored),
    'an offset': at(new ArrayBuffer(size)), 'a DataView': at(new ArrayBuffer(size), (...a) => new DataView(...a)), 'shared': at(new SharedArrayBuffer(size)),
    'resizable': at(new ArrayBuffer(size, { maxByteLength: 2 * size })), 'WebAssembly memory': at(new WebAssembly.Memory({ initial: size / 65536 }).buffer),
    'another realm': vm.runInNewContext('(b) => new Uint8Array(b)')(stored),
  };
  for (const [name, view] of Object.entries(views)) {
    same(inflateSync(view, 'zlib').output, large);
    assert.deepEqual([crc32(view), adler32(view)], [crc32(stored), adler32(stored)], name);
    same(await through(inflateStream('zlib'), [view]), large);
    const inflater = new Inflater();
    assert.equal(inflater.push(view), 65536, name);
    same(inflater.unread, stored.subarray(0, 65536));
  }
  for (const Wide of [Float64Array, BigInt64Array, Uint16Array]) { const view = new Wide(stored.buffer.slice(stored.byteOffset, stored.byteOffset + 8000)); assert.equal(crc32(view), crc32(stored.subarray(0, 8000))); }
  const own = (name, value) => Object.defineProperty(new Uint8Array(packed).buffer, name, { value }), tag = Symbol.toStringTag;
  for (const odd of [own('length', 0), new Uint8Array(own(tag, 'Memory')), Object.setPrototypeOf(own(tag, 'ArrayBuffer'), Uint8Array.prototype)]) same(inflateSync(odd, 'zlib').output, text);
  for (const fake of [{ [Symbol.toStringTag]: 'ArrayBuffer' }, new Proxy(new ArrayBuffer(8), {}), new Proxy(new Uint8Array(8), {}), Object.create(Uint8Array.prototype)]) assert.throws(() => crc32(fake), TypeError);
});

test('an inflater takes its own memory as input', () => {
  const inflater = new Inflater(), inner = zlib.deflateSync(text);
  inflater.push(zlib.deflateSync(inner));
  inflater.start('zlib');
  assert.equal(inflater.step(), 'done');
  inflater.push(inflater.output);
  inflater.start('zlib');
  assert.equal(inflater.step(), 'done');
  same(inflater.output, text);
  assert.throws(() => inflateSync(inflater.memory, 'zlib'), InflateError);
  assert.equal(crc32(inflater.output), crc32(text));
});

test('a limit holds wherever in the options it comes from', async () => {
  class Options { get maxOutput() { return 5; } }
  for (const options of [{ maxOutput: 5 }, Object.create({ maxOutput: 5 }), new Options(), Object.defineProperty({}, 'maxOutput', { value: 5 }), Object.assign(Object.create(null), { maxOutput: 5 })]) {
    assert.throws(() => inflateSync(packed, 'zlib', options), failsWith('OUTPUT_LIMIT'));
    assert.throws(() => gunzipSync(file, options), failsWith('OUTPUT_LIMIT'));
    await assert.rejects(through(inflateStream('zlib', options), [packed]), failsWith('OUTPUT_LIMIT'));
    await assert.rejects(through(gunzipStream(options), [file]), failsWith('OUTPUT_LIMIT'));
  }
});

test('options are read once, and may call the library or throw', async () => {
  let reads = 0;
  const options = { get maxOutput() { reads++; same(inflateSync(packed, 'zlib').output, text); if (reads > 1) throw new Error('read twice'); return 100; } };
  const calls = [() => inflateSync(packed, 'zlib', options).output, () => gunzipSync(file, options), () => through(inflateStream('zlib', options), [packed]), () => through(gunzipStream(options), [file])];
  const broken = { get maxOutput() { throw new InflateError('CORRUPT', 'not your business'); } };
  const made = await instances(async () => {
    for (const call of calls) { reads = 0; same(await call(), text); assert.equal(reads, 1); }
    for (const call of [() => inflateSync(packed, 'zlib', broken), () => gunzipSync(file, broken), () => inflateStream('zlib', broken), () => gunzipStream(broken)]) assert.throws(call, /not your business/);
  });
  assert.equal(made.length, 0);
});

test('when memory runs out the inflater goes back', async () => {
  const { value } = Object.getOwnPropertyDescriptor(globalThis, 'Uint8Array'), { allocUnsafeSlow } = Buffer, full = () => { throw new RangeError('Array buffer allocation failed'); };
  const made = await instances(() => {
    Buffer.allocUnsafeSlow = full;
    globalThis.Uint8Array = class extends value { constructor(...args) { if (args[0] > 1000) full(); super(...args); } };
    try { for (let i = 0; i < 6; i++) for (const options of [{}, { expectedSize: large.length }]) assert.throws(() => inflateSync(stored, 'zlib', options), /allocation failed/); } finally { globalThis.Uint8Array = value; Buffer.allocUnsafeSlow = allocUnsafeSlow; }
    same(inflateSync(stored, 'zlib').output, large);
  });
  assert.equal(made.length, 0);
});

test('and when it runs out for a moment, the output is still an array of its own', () => {
  const { allocUnsafeSlow } = Buffer, plain = large.subarray(0, 20000), data = zlib.deflateRawSync(plain, { level: 0 });
  Buffer.allocUnsafeSlow = () => { Buffer.allocUnsafeSlow = allocUnsafeSlow; throw new RangeError('Array buffer allocation failed'); };
  let output;
  try { ({ output } = inflateSync(data, 'raw', { expectedSize: plain.length })); } finally { Buffer.allocUnsafeSlow = allocUnsafeSlow; }
  same(output, plain);
  assert.equal(output.buffer.byteLength, plain.length);
});

test('onTrailing may keep what it gets, also from a Buffer that is used again', async () => {
  const kept = [], chunk = Buffer.alloc(100000, 1), rest = 200000 - packed.length;
  packed.copy(chunk);
  same(await through(inflateStream('zlib', { onTrailing: (bytes) => { kept.push(bytes); } }), [chunk, chunk], () => chunk.fill(1)), text);
  same(Buffer.concat(kept), Buffer.alloc(rest, 1));
  chunk.fill(2);
  same(Buffer.concat(kept), Buffer.alloc(rest, 1));
  for (const bytes of kept) assert(bytes.constructor === Uint8Array && bytes.buffer.byteLength === bytes.length);
});

test('a chunk that is detached too early is an error, not a gap', async () => {
  const [one, two, three] = ['one', 'two', 'three'].map((word, i) => new Uint8Array(zlib.deflateRawSync(word, i < 2 ? F : {})));
  const { writable, readable, result } = inflateStream('raw'), writer = writable.getWriter(), reader = readable.getReader(), fine = writer.write(one);
  for (const promise of [writer.closed, reader.closed]) promise.catch(() => {});
  assert.equal(Buffer.from((await soon(reader.read())).value).toString(), 'one');
  reader.read().catch(() => {}); // so that the first chunk is done
  await soon(fine);
  const early = writer.write(two);
  structuredClone(two.buffer, { transfer: [two.buffer] });
  writer.write(three).catch(() => {});
  await assert.rejects(soon(early), TypeError);
  await assert.rejects(soon(result), TypeError);
});

test('a chunk that is detached half-way is an error too, even if the stream could end there', async () => {
  const { writable, readable, result } = inflateStream('raw', { onTrailing() {} }), writer = writable.getWriter(), reader = readable.getReader(), chunk = new Uint8Array(zlib.deflateRawSync(Buffer.alloc(2e5, 'a'), { level: 0 })), write = writer.write(chunk);
  for (const promise of [writer.closed, reader.closed]) promise.catch(() => {});
  await soon(reader.read());
  structuredClone(chunk.buffer, { transfer: [chunk.buffer] });
  writer.close().catch(() => {});
  await assert.rejects((async () => { while (!(await soon(reader.read())).done); })(), TypeError);
  await assert.rejects(soon(write), { name: 'TypeError', message: 'the ArrayBuffer of a chunk was detached or resized before its write had settled' });
  await assert.rejects(soon(result), TypeError);
});

test('a chunk that becomes too short half-way is an error, and one that grows is as long as it was', async () => {
  for (const view of [true, false]) for (const more of [300, -1]) {
    const packed = zlib.deflateRawSync(Buffer.alloc(2e5)), buffer = new ArrayBuffer(packed.length + 100, { maxByteLength: 1000 }), chunk = new Uint8Array(buffer), got = [];
    chunk.set(packed);
    const { writable, readable, result } = inflateStream('raw', { onTrailing(bytes) { got.push(...bytes); } }), writer = writable.getWriter(), reader = readable.getReader(), write = writer.write(view ? chunk : buffer);
    for (const promise of [write, result, writer.closed, reader.closed]) promise.catch(() => {});
    await soon(reader.read());
    buffer.resize(packed.length + more);
    const reading = (async () => { while (!(await soon(reader.read())).done); })();
    if (more > 0) await Promise.all([reading, soon(write)]); else await Promise.all([reading, soon(write)].map((promise) => assert.rejects(promise, TypeError)));
    assert.equal(got.length, more > 0 ? 100 : 0);
  }
});

test('nor is one that is detached behind the end, before the stream has seen it', async () => {
  const { writable, readable, result } = inflateStream('zlib'), writer = writable.getWriter(), reader = readable.getReader(), behind = new Uint8Array(5);
  for (const promise of [writer.closed, reader.closed]) promise.catch(() => {});
  await soon(Promise.all([writer.write(packed), reader.read(), Promise.race([reader.read().catch(() => {}), turn()])])); // now it waits for the end of the input
  const writing = writer.write(behind);
  structuredClone(behind.buffer, { transfer: [behind.buffer] });
  for (const promise of [writing, result, reader.read()]) await assert.rejects(soon(promise), { name: 'TypeError', message: 'the ArrayBuffer of a chunk was detached or resized before its write had settled' });
});

const two = Buffer.concat([file, file]), check = zlib.crc32(large), calls = [() => same(inflateSync(stored, 'zlib').output, large), () => same(gunzipSync(two), Buffer.concat([text, text])), () => assert.equal(crc32(large), check)];
// in parts, because Bun gives a test five seconds
for (const [i, call] of calls.entries()) for (let size = 0; size < 6; size++) test(`a call that runs out of stack, wherever it does, leaves nothing behind for the next: ${['inflateSync', 'gunzipSync', 'crc32'][i]}, ${size} arguments`, () => {
  let failed = 0;
  // each level that has caught the error tries again, with a little more room than the one before
  const deeper = (...args) => { try { deeper(...args); } catch (error) { if (!(error instanceof RangeError)) throw error; failed++; call(); } };
  deeper(...Array(size).fill(0));
  assert(failed > 1);
  calls.forEach((other) => other());
});

/** Streams that wait for the rest of their input, 16 at least, so whatever was idle is in use. Returns what ends them. */
async function busy(n = 16) {
  const streams = Array.from({ length: n }, () => { const { writable, readable } = inflateStream('zlib'); return { writer: writable.getWriter(), reader: readable.getReader() }; });
  for (const { reader, writer } of streams) for (const promise of [reader.read(), reader.closed, writer.closed]) promise.catch(() => {});
  await Promise.all(streams.map(({ writer }) => writer.write(packed.subarray(0, 1))));
  return () => Promise.all(streams.map(({ reader }) => reader.cancel()));
}

test('an error that is not about the data comes out as it is', async () => {
  const { Instance } = WebAssembly, broken = Object.assign(new RangeError('Maximum call stack size exceeded'), { code: 'OUTPUT_LIMIT' }), free = await busy();
  let on = true;
  const failing = (real) => (...args) => { if (on) throw broken; return real(...args); };
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); const { exports } = this; return { exports: { ...exports, step: failing(exports.step), crc32: failing(exports.crc32) } }; } };
  try { for (const call of [() => gunzipSync(file), () => inflateSync(packed, 'zlib', { expectedSize: text.length }), () => crc32(text)]) assert.throws(call, (error) => error === broken); } finally { WebAssembly.Instance = Instance; on = false; }
  await free();
  same(gunzipSync(file), text);
});

/** A stream on an inflater of its own, whose module calls `step` instead of its step, with that one. */
async function stepping(step, use) {
  const { Instance } = WebAssembly, free = await busy();
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); const { exports } = this; return { exports: { ...exports, step: (budget) => step(exports.step, budget) } }; } };
  let stream;
  try { stream = inflateStream('zlib'); } finally { WebAssembly.Instance = Instance; }
  await use(stream); // it is the only idle one
  await free();
}

test('a step that breaks off, as for want of stack, is an error, and what was given is not given again', async () => {
  const broken = new RangeError('Maximum call stack size exceeded');
  let calls = 0;
  await stepping((real, budget) => { if (++calls === 2) throw broken; return real(budget); }, async ({ writable, readable, result }) => {
    const writer = writable.getWriter(), reader = readable.getReader();
    for (const promise of [writer.write(stored), writer.closed, reader.closed]) promise.catch(() => {});
    const { value } = await soon(reader.read());
    same(value, large.subarray(0, value.length));
    await assert.rejects(soon(reader.read()), broken);
    await assert.rejects(soon(result), broken);
  });
});

test('nor does the decoder run on the stack of whoever reads, which may be nearly used up', async () => {
  let reading = false, calls = 0;
  await stepping((real, budget) => { assert(!reading); calls++; return real(budget); }, async ({ writable, readable }) => {
    const writer = writable.getWriter(), reader = readable.getReader(), parts = [];
    writer.write(stored).then(() => writer.close()).catch(() => {});
    for (;;) {
      await turn(); // now nothing holds the platform up
      reading = true;
      const next = reader.read();
      reading = false;
      const { value, done } = await soon(next);
      if (done) break;
      parts.push(value);
    }
    same(Buffer.concat(parts), large);
  });
  assert(calls > 3);
});

test('timers fire while a bomb goes off', async () => {
  // writer and reader have all they need, so nothing here waits for the event loop
  const bomb = zlib.deflateRawSync(Buffer.alloc(2 ** 25)), { writable, readable, result } = inflateStream('raw'), writer = writable.getWriter(), reader = readable.getReader(), reason = new Error('took too long');
  for (const promise of [writer.closed, reader.closed, writer.write(bomb)]) promise.catch(() => {});
  let size = 0;
  setImmediate(() => writer.abort(reason));
  await assert.rejects((async () => { for (let next; !(next = await reader.read()).done;) size += next.value.length; })(), reason);
  assert(size < 2 ** 24, `it stopped after ${size} bytes`);
  await assert.rejects(result, reason);
});

test('a stream that is over keeps no inflater', async () => {
  const gc = globalThis.Bun ? () => globalThis.Bun.gc(true) : (v8.setFlagsFromString('--expose-gc'), vm.runInNewContext('gc')), kept = [];
  const memories = await instances(async () => {
    for (let i = 0; i < 60; i++) kept.push(inflateStream('zlib', { onTrailing() {} }));
    const readers = kept.map(({ readable }) => readable.getReader()), writers = kept.map(({ writable }) => writable.getWriter());
    for (const reader of readers) reader.read().catch(() => {});
    await Promise.all(writers.map((writer) => writer.write(packed.subarray(0, 1)))); // now each has one
    await soon(Promise.all(kept.map((_, i) => (i % 2 ? readers[i].cancel() : (async () => { writers[i].write(packed.subarray(1)); while (!(await readers[i].read()).done); await writers[i].close(); })()))));
  });
  for (let i = 0; i < 8; i++) { await turn(); gc(); }
  const alive = memories.filter((memory) => memory.deref()).length;
  assert(memories.length === 44 && kept.length === 60, `${memories.length} were made`);
  assert(alive <= 20, `${alive} of ${memories.length} are still there`); // 16 are idle; a few may hang on in registers
});

test('nor one that has failed the chunk that was being written', async () => {
  const gc = globalThis.Bun ? () => globalThis.Bun.gc(true) : (v8.setFlagsFromString('--expose-gc'), vm.runInNewContext('gc'));
  const kept = [], chunks = await Promise.all(Array.from({ length: 30 }, async () => {
    const stream = inflateStream('zlib'), chunk = new Uint8Array(1000).fill(0xff);
    kept.push(stream);
    const writing = stream.writable.getWriter().write(chunk);
    await assert.rejects(soon(stream.readable.getReader().read()), { code: 'CORRUPT' });
    await assert.rejects(soon(writing), { code: 'CORRUPT' });
    return new WeakRef(chunk.buffer);
  }));
  for (let i = 0; i < 8; i++) { await turn(); gc(); }
  const alive = chunks.filter((chunk) => chunk.deref()).length;
  assert(kept.length === 30 && alive <= 4, `${alive} chunks are still there`);
});

test('works with what the platform makes of streams', async () => {
  const bad = Buffer.concat([stored.subarray(0, -1), Buffer.from([stored.at(-1) ^ 1])]), body = (data) => new Blob([data]).stream();
  const ways = {
    Response: async (data) => Buffer.from(await new Response(body(data).pipeThrough(inflateStream('zlib'))).arrayBuffer()),
    'Readable.fromWeb': (data) => drain(Readable.fromWeb(body(data).pipeThrough(inflateStream('zlib')))),
    'Duplex.fromWeb': async (data) => { const parts = []; await pipeline(Readable.from([data.subarray(0, 1000), data.subarray(1000)]), Duplex.fromWeb(inflateStream('zlib')), new Writable({ write(chunk, _, done) { parts.push(chunk); done(); } })); return Buffer.concat(parts); },
  };
  for (const [name, way] of Object.entries(ways)) {
    same(await soon(way(stored)), large);
    await assert.rejects(soon(way(bad)), failsWith('CORRUPT'), name);
    await assert.rejects(soon(way(stored.subarray(0, -5))), failsWith('TRUNCATED'), name);
  }
  assert.throws(() => inflateStream('zlib').readable.getReader({ mode: 'byob' }), TypeError);
});

test('a `pipeline` of Node that a signal stops says so, and not what the stream heard of it', { skip: 'Bun' in globalThis && 'its pipeline knows no pair of streams, not even one of its own' }, async () => {
  for (const pieces of [1, 50]) {
    const stop = new AbortController(), chunks = Array.from({ length: pieces }, (_, i) => stored.subarray(i * stored.length / pieces, (i + 1) * stored.length / pieces));
    const slow = new Writable({ highWaterMark: 1, write(chunk, _, done) { setTimeout(done, 2); stop.abort(); } });
    await assert.rejects(soon(pipeline(Readable.from(chunks), inflateStream('zlib'), slow, { signal: stop.signal })), { name: 'AbortError', code: 'ABORT_ERR' });
  }
});

test('an abort comes through where a test has replaced the microtasks as well as the timers', async () => {
  const { queueMicrotask } = globalThis, { writable, readable } = inflateStream('zlib'), writer = writable.getWriter(), reason = new Error('enough');
  writer.closed.catch(() => {});
  globalThis.queueMicrotask = () => {};
  try {
    const writing = writer.write(stored);
    await turn();
    const aborting = writer.abort(reason);
    await assert.rejects(soon(writing), reason);
    await soon(aborting);
  } finally { globalThis.queueMicrotask = queueMicrotask; }
  await assert.rejects(readable.getReader().read(), reason);
});

test('both ends can go to a worker', { skip: 'Bun' in globalThis && 'Bun cannot transfer streams' }, async () => {
  const worker = new Worker(`const { parentPort } = require('node:worker_threads');
    parentPort.once('message', async ({ readable, writable }) => {
      new Blob([${JSON.stringify([...packed])}].map((bytes) => new Uint8Array(bytes))).stream().pipeTo(writable);
      parentPort.postMessage(await new Response(readable).text());
    });`, { eval: true });
  const { readable, writable, result } = inflateStream('zlib');
  worker.postMessage({ readable, writable }, [readable, writable]);
  const [[got]] = await soon(Promise.all([once(worker, 'message'), result]));
  assert.equal(got, text.toString());
  await worker.terminate();
});
