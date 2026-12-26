// inflateStream and gunzipStream: what comes out, how much is held in memory,
// and that everything settles however a stream ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { InflateError, crc32, gunzipStream, gunzipSync, inflateStream, inflateSync } from '../lib/index.js';
import module from '../lib/inflate-bytes.js';
import { random } from './streams.js';

const r = random(6);
const plain = Buffer.concat([Buffer.from('All work and no play makes Jack a dull boy. '.repeat(5000)), r.bytes(100000)]);
const compressed = { zlib: zlib.deflateSync(plain), gzip: zlib.gzipSync(plain), raw: zlib.deflateRawSync(plain), small: zlib.deflateSync('small') };
const failsWith = (code) => (error) => error instanceof InflateError && error.code === code;

const source = (data, size = data.length) => {
  let at = 0;
  return new ReadableStream({ pull(controller) { if (at >= data.length) return controller.close(); controller.enqueue(new Uint8Array(data.subarray(at, at += size))); } });
};
async function collect(readable) { const parts = []; for await (const chunk of readable) parts.push(chunk); return Buffer.concat(parts); }
/** Everything that can happen by itself has happened. */
const turn = () => new Promise((resolve) => setImmediate(resolve));
/** Fails instead of hanging the whole run. */
const soon = (promise) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('still pending')), 30000); })]).finally(() => clearTimeout(timer)); };
const quiet = (stream) => { const writer = stream.writable.getWriter(), reader = stream.readable.getReader(); writer.closed.catch(() => {}); reader.closed.catch(() => {}); return { writer, reader, result: stream.result }; };

test('inflates in chunks of any size', async () => {
  for (const [format, data] of Object.entries(compressed).slice(0, 3)) for (const size of [data.length, 4096, 997]) {
    const stream = inflateStream(format);
    assert((await soon(collect(source(data, size).pipeThrough(stream)))).equals(plain));
    assert.deepEqual(await soon(stream.result), { consumed: data.length, produced: plain.length });
  }
  const stream = inflateStream('zlib');
  assert.equal((await soon(collect(source(zlib.deflateSync('x'), 1).pipeThrough(stream)))).toString(), 'x');
});

test('every chunk is at most 64 KiB, with a buffer of its own', async () => {
  for await (const chunk of source(compressed.zlib).pipeThrough(inflateStream('zlib'))) assert(chunk.length > 0 && chunk.buffer.byteLength === chunk.length && chunk.length <= 65536);
});

test('makes output only when it is read', async () => {
  // 1 GiB from one chunk of 1 MiB. Whoever reads three chunks has three chunks made, not all of them.
  const { writer, reader, result } = quiet(inflateStream('zlib', { maxOutput: 2 ** 30 }));
  const bomb = Buffer.concat([zlib.deflateSync(Buffer.alloc(2 ** 28), { finishFlush: zlib.constants.Z_SYNC_FLUSH }), ...Array(3).fill(zlib.deflateRawSync(Buffer.alloc(2 ** 28), { finishFlush: zlib.constants.Z_SYNC_FLUSH }))]);
  const before = process.memoryUsage().rss;
  let written = false;
  writer.write(bomb).then(() => { written = true; }, () => {});
  for (let i = 0; i < 3; i++) assert((await soon(reader.read())).value.length <= 65536);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert(process.memoryUsage().rss - before < 50e6, 'the process has grown');
  assert.equal(written, false, 'the write must wait for the reader');
  await reader.cancel();
  await assert.rejects(soon(result));
});

test('nothing at all happens before somebody reads', async () => {
  const { writer, reader } = quiet(inflateStream('zlib'));
  const writing = writer.write(compressed.zlib.subarray(0, 5)).then(() => 'taken');
  await turn();
  assert.equal(await Promise.race([writing, turn().then(() => 'waiting')]), 'waiting');
  reader.read().catch(() => {});
  assert.equal(await soon(writing), 'taken');
  await reader.cancel();
});

test('instances are used again, however a stream or a call ends, and 16 are kept', async () => {
  const { Instance, Module } = WebAssembly;
  let made = 0, compiled = 0;
  WebAssembly.Module = class extends Module { constructor(...args) { super(...args); compiled++; } };
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); made++; } };
  try {
    const together = async (n) => { // n streams that have an inflater at the same time
      const streams = Array.from({ length: n }, () => quiet(inflateStream('zlib')));
      for (const { reader } of streams) reader.read().catch(() => {});
      await Promise.all(streams.map(({ writer }) => writer.write(compressed.zlib.subarray(0, 1))));
      await Promise.all(streams.map(({ reader }) => reader.cancel()));
    };
    inflateSync(zlib.deflateSync(Buffer.alloc(200000), { level: 0 }), 'zlib'); // so there is one with more memory
    await together(21); // now 16 are idle
    made = 0;
    for (let i = 0; i < 5; i++) {
      inflateSync(compressed.zlib, 'zlib');
      crc32(plain);
      assert.throws(() => inflateSync(compressed.gzip, 'zlib'), InflateError);
      assert.throws(() => inflateSync(compressed.zlib, 'zlob'), TypeError);
      assert.throws(() => gunzipSync(compressed.zlib), InflateError);
      assert.throws(() => inflateStream('zlob'), TypeError);
      assert.throws(() => gunzipStream({ maxOutput: -1 }), RangeError);
      await collect(source(compressed.zlib).pipeThrough(inflateStream('zlib')));
      await assert.rejects(collect(source(compressed.zlib).pipeThrough(gunzipStream())), InflateError);
      await assert.rejects(collect(inflateStream('zlib', { expectedSize: 2, maxOutput: 1 }).readable), InflateError);
      await together(16);
    }
    assert.equal(made, 0);
    await together(21);
    assert.equal(made, 5);
    await together(21);
    assert.equal(made, 10);
    assert.equal(compiled, 0); // the module is there since the first test, and goes for all
  } finally { Object.assign(WebAssembly, { Instance, Module }); }
});

test('a write is done with its chunk when it settles', async () => {
  const { writer, reader } = quiet(inflateStream('zlib')), data = compressed.zlib, chunk = new Uint8Array(1000), parts = [];
  const reading = (async () => { for (let next; !(next = await reader.read()).done;) parts.push(next.value); })();
  for (let at = 0; at < data.length; at += 1000) {
    chunk.set(data.subarray(at, at + 1000));
    await writer.write(chunk.subarray(0, Math.min(1000, data.length - at)));
    chunk.fill(0xee);
  }
  await writer.close();
  await reading;
  assert(Buffer.concat(parts).equals(plain));
});

test('many streams at once stay apart', async () => {
  const plains = Array.from({ length: 20 }, (_, i) => Buffer.from(`tenant ${i} `.repeat(20000 + i)));
  const got = await Promise.all(plains.map((p, i) => collect(source(zlib.deflateSync(p), 50 + i).pipeThrough(inflateStream('zlib')))));
  got.forEach((output, i) => assert(output.equals(plains[i])));
});

test('damage and limits fail on every side', async () => {
  const flipped = Buffer.from(compressed.zlib);
  flipped[flipped.length - 1] ^= 1;
  const cases = [
    ['CORRUPT', flipped, {}], ['TRUNCATED', compressed.zlib.subarray(0, -1), {}], ['TRUNCATED', new Uint8Array(0), {}],
    ['OUTPUT_LIMIT', compressed.zlib, { maxOutput: 1000 }], ['SIZE_MISMATCH', compressed.zlib, { expectedSize: 1000 }], ['SIZE_MISMATCH', compressed.zlib, { expectedSize: 1e6 }],
  ];
  for (const [code, data, options] of cases) for (const size of [data.length || 1, 700]) {
    const stream = inflateStream('zlib', options), piping = source(data, size).pipeTo(stream.writable);
    piping.catch(() => {});
    await assert.rejects(soon(collect(stream.readable)), failsWith(code));
    await assert.rejects(soon(piping), failsWith(code));
    await assert.rejects(soon(stream.result), failsWith(code));
  }
});

test('who writes a bad chunk hears of it, and so does whoever closes too early', async () => {
  const flipped = Buffer.from(compressed.zlib);
  flipped[flipped.length - 1] ^= 1;
  for (const [code, data] of [['CORRUPT', flipped], ['TRAILING_DATA', Buffer.concat([compressed.zlib, Buffer.from('!')])], ['TRUNCATED', compressed.zlib.subarray(0, -1)]]) {
    const { writer, reader } = quiet(inflateStream('zlib'));
    (async () => { while (!(await reader.read()).done); })().catch(() => {});
    if (code === 'TRUNCATED') await soon(writer.write(data));
    await assert.rejects(soon(code === 'TRUNCATED' ? writer.close() : writer.write(data)), failsWith(code));
    await assert.rejects(soon(writer.closed), failsWith(code));
  }
});

test('trailing data is an error, however it is cut', async () => {
  for (const data of [Buffer.concat([compressed.zlib, Buffer.from('!')]), Buffer.concat([compressed.zlib, Buffer.alloc(200000)])]) for (const size of [data.length, 65536, 997]) {
    const stream = inflateStream('zlib');
    await assert.rejects(soon(collect(source(data, size).pipeThrough(stream))), failsWith('TRAILING_DATA'));
    await assert.rejects(soon(stream.result), failsWith('TRAILING_DATA'));
  }
});

test('onTrailing gets every byte after the end, in order, and holds the writer up', async () => {
  const after = r.bytes(200000);
  for (const size of [1e6, 65536, 997]) {
    const parts = [];
    let busy = 0;
    const stream = inflateStream('zlib', { async onTrailing(bytes) { assert.equal(busy++, 0); await null; parts.push(Buffer.from(bytes)); busy--; } });
    const piping = source(Buffer.concat([compressed.zlib, after]), size).pipeTo(stream.writable);
    assert((await soon(collect(stream.readable))).equals(plain));
    assert.deepEqual(await soon(stream.result), { consumed: compressed.zlib.length, produced: plain.length });
    await soon(piping);
    assert(Buffer.concat(parts).equals(after));
  }
});

test('with onTrailing the output ends when the stream does, though the writer stays open', async () => {
  const { writer, reader, result } = quiet(inflateStream('zlib', { onTrailing: () => { throw new Error('no room'); } }));
  const writing = writer.write(Buffer.concat([zlib.deflateSync('one'), Buffer.from('two')]));
  writing.catch(() => {});
  assert.equal(Buffer.from((await soon(reader.read())).value).toString(), 'one');
  assert.equal((await soon(reader.read())).done, true);
  assert.equal((await soon(result)).produced, 3);
  await assert.rejects(soon(writing), /no room/); // its errors go to the writer
});

test('nothing that goes wrong in onTrailing or after the end spoils the stream, however it is cut', async () => {
  const one = zlib.deflateSync('one'), both = Buffer.concat([one, Buffer.from('two and three')]), reason = new Error('no room');
  const ways = {
    throws: () => { throw reason; },
    rejects: () => Promise.reject(reason),
    'rejects later': async () => { await turn(); throw reason; },
    cancels: ({ reader }) => { reader.cancel(reason).catch(() => {}); },
    aborts: ({ writer }) => { writer.abort(reason).catch(() => {}); },
  };
  for (const [way, act] of Object.entries(ways)) for (const past of [0, 1]) for (const waits of [false, true]) {
    const name = `onTrailing ${way}, the first chunk ends ${past ? 'behind the end' : 'at the end'}, the second is written ${waits ? 'when the first is done' : 'at once'}`;
    const calls = [], all = quiet(inflateStream('zlib', { onTrailing: (bytes) => { calls.push(bytes.length); return act(all); } })), { writer, reader, result } = all;
    const first = writer.write(both.subarray(0, one.length + past));
    first.catch(() => {});
    const second = (async () => { if (waits) await first; return writer.write(both.subarray(one.length + past)); })();
    second.catch(() => {});
    assert.equal(Buffer.from((await soon(reader.read())).value).toString(), 'one', name);
    assert.equal((await soon(reader.read())).done, true, name);
    assert.deepEqual(await soon(result), { consumed: one.length, produced: 3 }, name);
    // The writer hears of it. A write in which somebody cancels or aborts is still a good one.
    const good = way === 'cancels' || way === 'aborts', settled = await soon(Promise.allSettled([first, second]));
    assert.deepEqual(settled.map((write) => write.reason), way === 'cancels' ? [undefined, undefined] : past ? [good ? undefined : reason, reason] : [undefined, good ? undefined : reason], name);
    assert.deepEqual(calls, way === 'cancels' && past ? [past, both.length - one.length - past] : [past || both.length - one.length], name);
  }
});

test('cancel, abort and chunks of the wrong type settle everything', async () => {
  const reason = new Error('client went away');
  const ends = [
    ({ reader }) => reader.cancel(reason),
    ({ writer }) => writer.abort(reason),
  ];
  for (const end of ends) for (const started of [false, true]) for (const reading of [false, true]) for (const later of [false, true]) {
    const all = quiet(inflateStream('zlib'));
    const pending = [];
    if (started) pending.push(all.writer.write(compressed.zlib.subarray(0, 20)));
    if (reading) pending.push(all.reader.read());
    pending.forEach((p) => p.catch(() => {}));
    if (later) await turn();
    await soon(end(all));
    await assert.rejects(soon(all.result), reason);
    await soon(Promise.allSettled([...pending, all.reader.closed, all.writer.closed]));
  }
  for (const reason of [undefined, null, 0, '', false]) { // a reason may be anything, and only if there is none do we give one
    const cancelled = quiet(inflateStream('zlib')), aborted = quiet(inflateStream('zlib'));
    await cancelled.reader.cancel(reason);
    await aborted.writer.abort(reason);
    for (const { result } of [cancelled, aborted]) await assert.rejects(soon(result), (error) => (reason === undefined ? error.name === 'AbortError' && /^The (readable side was cancelled|writable side was aborted)$/.test(error.message) : error === reason));
  }

  const stream = quiet(inflateStream('zlib'));
  await assert.rejects(soon(stream.writer.write('text')), TypeError);
  await assert.rejects(soon(stream.reader.read()), TypeError);
  await assert.rejects(soon(stream.result), TypeError);
});

test('all may be written and closed before anybody reads', async () => {
  for (const [data, open, expected] of [[compressed.zlib, () => inflateStream('zlib'), plain], [compressed.gzip, gunzipStream, plain], [compressed.zlib.subarray(0, 100), () => inflateStream('zlib'), 'TRUNCATED'], [undefined, () => inflateStream('zlib'), 'TRUNCATED']]) {
    const { writer, reader, result } = quiet(open()), settled = [...(data ? [writer.write(data)] : []), writer.close()];
    settled.forEach((p) => p.catch(() => {}));
    await turn();
    const parts = [], reading = (async () => { for (let next; !(next = await reader.read()).done;) parts.push(next.value); })();
    if (expected === 'TRUNCATED') for (const p of [reading, result, settled.at(-1)]) await assert.rejects(soon(p), failsWith('TRUNCATED'));
    else { await soon(Promise.all([reading, ...settled])); assert(Buffer.concat(parts).equals(expected)); }
  }
});

test('abort does not wait for a write in progress, nor that for a reader', async () => {
  const { writer, reader, result } = quiet(inflateStream('zlib')), writing = writer.write(compressed.zlib), reason = new Error('enough');
  writing.catch(() => {});
  await turn();
  await soon(writer.abort(reason));
  await assert.rejects(soon(result), reason);
  await soon(Promise.allSettled([writing]));
  await assert.rejects(soon(reader.read()), reason);
  // without a reason there is one all the same
  const other = quiet(inflateStream('zlib'));
  await soon(other.writer.abort());
  await assert.rejects(soon(other.result), { name: 'AbortError' });
});

test('empty chunks mean nothing, wherever they are', async () => {
  const parts = [], none = new Uint8Array(0), data = compressed.zlib;
  for (const onTrailing of [undefined, (bytes) => { parts.push(bytes); }]) {
    const { writer, reader, result } = quiet(inflateStream('zlib', { onTrailing })), got = [];
    const reading = (async () => { for (let next; !(next = await reader.read()).done;) got.push(next.value); })();
    for (const chunk of [none, data.subarray(0, 100), none, none, data.subarray(100), none, none]) await soon(writer.write(chunk));
    await soon(writer.close());
    await soon(reading);
    assert(Buffer.concat(got).equals(plain));
    assert.deepEqual(await result, { consumed: data.length, produced: plain.length });
  }
  assert.deepEqual(parts, []);
});

test('without onTrailing the output does not end before the input does', async () => {
  for (const more of [undefined, 'trailing']) {
    const { writer, reader } = quiet(inflateStream('zlib'));
    writer.write(zlib.deflateSync('one')).catch(() => {});
    assert.equal(Buffer.from((await soon(reader.read())).value).toString(), 'one');
    const end = reader.read();
    end.catch(() => {});
    assert.equal(await Promise.race([end, new Promise((resolve) => setTimeout(resolve, 20, 'open'))]), 'open');
    if (more) { writer.write(Buffer.from(more)).catch(() => {}); await assert.rejects(soon(end), failsWith('TRAILING_DATA')); }
    else { await soon(writer.close()); assert.equal((await soon(end)).done, true); }
  }
});

test('onTrailing may keep what it gets, and the writer may reuse what it gave', async () => {
  const kept = [], { writer, reader } = quiet(inflateStream('zlib', { onTrailing: (bytes) => { kept.push(bytes); } }));
  const reading = (async () => { while (!(await reader.read()).done); })();
  const chunk = new Uint8Array(200000);
  chunk.set(zlib.deflateSync('x'));
  const rest = Buffer.from(chunk.subarray(zlib.deflateSync('x').length));
  await soon(writer.write(chunk));
  await reading;
  chunk.fill(1);
  await soon(writer.write(chunk));
  chunk.fill(2);
  inflateSync(compressed.zlib, 'zlib'); // may well use the same instance
  assert(Buffer.concat(kept).equals(Buffer.concat([rest, Buffer.alloc(200000, 1)])));
  for (const { buffer, byteLength } of kept) assert.equal(buffer.byteLength, byteLength);
});

test('what came before an error is delivered, then the error', async () => {
  const text = 'a line that is fine\n'.repeat(50), good = zlib.deflateRawSync(text, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  const { writer, reader } = quiet(inflateStream('raw'));
  writer.write(Buffer.concat([good, Buffer.from([7])])).catch(() => {}); // a block of the reserved type
  assert.equal(Buffer.from((await soon(reader.read())).value).toString(), text);
  await assert.rejects(soon(reader.read()), failsWith('CORRUPT'));
});

test('input that makes no output does not hold up the event loop', async () => {
  const empty = Buffer.alloc(5 * 13000), a = Buffer.alloc(65536, 'a'), none = new Uint8Array(65536); // empty stored blocks, a long name, padding
  for (let at = 0; at < empty.length; at += 5) empty.writeUInt16LE(0xffff, at + 3);
  const cases = [[inflateStream('raw'), empty, empty], [inflateStream('gzip'), Buffer.from([0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 0]), a], [gunzipStream(), zlib.gzipSync(''), none]];
  for (const [stream, first, more] of cases) {
    const { writer, reader } = quiet(stream);
    reader.read().catch(() => {});
    await soon(writer.write(first));
    let turns = 0;
    const timer = setInterval(() => { turns++; }, 0);
    for (let i = 0; i < 200; i++) await soon(writer.write(more));
    clearInterval(timer);
    assert(turns >= 2, `the event loop had ${turns} turns`);
    await reader.cancel();
  }
});

const bomb = Buffer.concat(Array(64).fill(zlib.gzipSync(Buffer.alloc(2 ** 24)))); // 1 GiB

let copies = 0;
/** Puts something in the place of the globals that lib/index.js takes its turns with, while `run` runs. It looks at them when it is loaded, so that takes a new copy each time. */
async function having(globals, run) {
  const real = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name in globals) Object.defineProperty(globalThis, name, { value: globals[name], configurable: true, writable: true });
  try {
    await import(`../lib/index.js?${++copies}`);
    return await run();
  } finally {
    for (const name in real) if (real[name]) Object.defineProperty(globalThis, name, real[name]); else delete globalThis[name];
    await import(`../lib/index.js?${++copies}`);
  }
}
// A stream belongs to the entry that was there when it began, so it has to begin inside of `run`.
/** Runs something on a clock that goes on by `ms` whenever somebody looks, so that it goes the same way on a slow machine. */
async function clocked(ms, run) {
  const { performance } = globalThis, own = Object.getOwnPropertyDescriptor(performance, 'now');
  let time = 0;
  Object.defineProperty(performance, 'now', { value: () => time += ms, configurable: true, writable: true });
  try { return await run(); } finally { if (own) Object.defineProperty(performance, 'now', own); else delete performance.now; }
}
/** Counts the turns that the event loop gets while `run` runs, on such a clock. */
async function turnsIn(run, ms = 0) {
  const { setImmediate } = globalThis;
  let turns = 0;
  await clocked(ms, () => having({ setImmediate(...args) { turns++; return setImmediate(...args); } }, run));
  return turns;
}

test('the event loop gets a turn for every 2 MiB, and not after each step, or for every 2 ms, if that is less', async () => {
  // a turn is cheap in Node, but not everywhere
  const zeros = zlib.deflateSync(Buffer.alloc(2 ** 25)), stored = zlib.deflateSync(Buffer.alloc(2 ** 24), { level: 0 }); // what goes in counts as well as what comes out
  for (const [data, ms, least, most] of /** @type {const} */ ([[zeros, 0, 16, 20], [stored, 0, 15, 20], [zeros, 0.02, 16, 20], [zeros, 1, 290, 300], [zeros, 3, 580, 590]])) { // zeros take 586 steps
    const turns = await turnsIn(async () => { const { writer, reader } = quiet(inflateStream('zlib')); writer.write(data).then(() => writer.close()).catch(() => {}); while (!(await soon(reader.read())).done); }, ms);
    assert(turns >= least && turns <= most, `${turns} turns for ${data === zeros ? 'zeros' : 'stored data'}, at ${ms} ms for each step`);
  }
});

/** `n` streams with an inflater each; fewer in Bun, where an instance takes milliseconds and a test has five seconds. */
const crowd = (n) => ('Bun' in globalThis ? Math.ceil(n / 5) : n);

// Counted in the turns that a timer has a chance in, which is not each of them. With a budget for each stream it would be fifty times as much.
for (const [many, size] of [[50, 2 ** 22], [crowd(300), 2 ** 20]]) test(`many streams at once get no more time between two turns than one: ${many}`, async () => {
  const data = zlib.gzipSync(Buffer.alloc(size, 'many streams '));
  let since = 0, most = 0, all = 0;
  // a timer of workerd's takes 2 ms at least, and scheduler.wait(0) no more than the turn
  const { scheduler } = /** @type {any} */ (globalThis), after = scheduler?.wait ? (run) => scheduler.wait(0).then(run) : setTimeout;
  const chance = () => { most = Math.max(most, since); since = 0; if (all < many * size) after(chance); };
  after(chance);
  await Promise.all(Array.from({ length: many }, async () => { for await (const { length } of source(data).pipeThrough(gunzipStream())) { all += length; since += length; } }));
  assert.equal(all, many * size);
  assert(most <= 2 ** 23, `${most / 2 ** 20} MiB of ${many} streams between two turns`);
});

for (const [format, open] of /** @type {const} */ ([['zlib', () => inflateStream('zlib')], ['gzip', gunzipStream]])) test(`each waits for no more than a step of every other: a small stream of ${format} does not stand behind bombs, and no bomb overtakes another`, async () => {
  const bombs = Array.from({ length: crowd(40) }, () => ({ ...quiet(gunzipStream()), size: 0 })), step = 65536;
  const reading = Promise.all(bombs.map(async (b) => { b.writer.write(bomb).catch(() => {}); for (let next; !(next = await b.reader.read()).done;) b.size += next.value.length; }));
  while (bombs.some(({ size }) => size < 2 ** 23)) await turn();
  const start = bombs.map(({ size }) => size); // all are in the second lane, which they have come to one by one
  for (let i = 0; i < 20; i++) {
    const from = bombs.map(({ size }) => size), before = from.map((size, n) => size - start[n]);
    assert(Math.max(...before) - Math.min(...before) <= bombs.length * step, 'one is far ahead'); // nobody waits while there is work left in a turn, so one may have most of it
    assert.equal((await collect(source(format === 'zlib' ? compressed.small : zlib.gzipSync('small')).pipeThrough(open()))).toString(), 'small');
    const during = Math.max(...bombs.map(({ size }, n) => size - from[n]));
    assert(during <= 160 / bombs.length * step, `a bomb made ${during} bytes while a small stream waited`);
    for (let n = i; n >= 0; n--) await turn();
  }
  // Nor one that comes in many small pieces: every piece is a step, but it does not wait for all the bombs before each.
  const small = plain.subarray(-300), data = zlib.deflateSync(small);
  const inPieces = async (size) => {
    let turns = 0, counting = true;
    (function count() { turns++; if (counting) setImmediate(count); })();
    assert((await soon(collect(source(data, size).pipeThrough(inflateStream('zlib'))))).equals(small));
    counting = false;
    assert(turns <= 100, `${turns} turns for ${Math.ceil(data.length / size)} pieces`);
  };
  await clocked(0, () => inPieces(1));
  await clocked(1000, () => inPieces(80)); // each step takes a second: that is not the fault of a small stream, so it stays where it is
  for (const { reader } of bombs) reader.cancel();
  await reading;
});

test('an error in a step that has waited for its turn is that stream\'s error', async () => {
  const good = zlib.deflateRawSync(Buffer.alloc(200000), { finishFlush: zlib.constants.Z_SYNC_FLUSH }), bad = Buffer.concat([good, Buffer.from([7])]);
  await Promise.all(Array.from({ length: crowd(100) }, async (_, i) => {
    let size = 0;
    const reading = (async () => { for await (const { length } of source(i % 2 ? bad : Buffer.concat([good, Buffer.from([3, 0])])).pipeThrough(inflateStream('raw'))) size += length; })();
    if (i % 2) await assert.rejects(reading, failsWith('CORRUPT')); else await reading;
    assert.equal(size, 200000);
  }));
});

for (const [format, data, open] of /** @type {const} */ ([['zlib', compressed.small, () => inflateStream('zlib')], ['gzip', zlib.gzipSync('small'), gunzipStream]])) test(`small streams of ${format} share the turns and the inflaters, however many there are`, async () => {
  const { Instance } = WebAssembly;
  let instances = 0;
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); instances++; } };
  try {
    const turns = await turnsIn(() => Promise.all(Array.from({ length: 2000 }, async () => { assert.equal((await collect(source(data).pipeThrough(open()))).toString(), 'small'); })));
    assert(turns <= 20 && (turns >= 15 || /** @type {any} */ (globalThis).scheduler?.wait), `${turns} turns for 2000 streams`); // a new one counts as 20 KiB; in workerd these turns are not used
  } finally { WebAssembly.Instance = Instance; }
  assert(instances <= 1, `${instances} instances`);
});

test('between two members a file holds no inflater, and it goes on with any', async () => {
  const { Instance } = WebAssembly, parts = Array.from({ length: 5 }, (_, i) => [Buffer.concat([zlib.gzipSync(`member ${i} `), Buffer.alloc(i)]), Buffer.alloc(3 * i)]).flat(); // with and without padding, which may come later
  let instances = 0;
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); instances++; } };
  try {
    const files = Array.from({ length: 40 }, () => { const s = gunzipStream(), text = collect(s.readable); return { writer: s.writable.getWriter(), result: s.result, text }; });
    for (const part of parts) for (const { writer } of files) await soon(writer.write(part));
    await Promise.all(files.map(({ writer }) => writer.close()));
    for (const { text, result } of files) {
      assert.equal((await text).toString(), 'member 0 member 1 member 2 member 3 member 4 ');
      assert.deepEqual(await result, { consumed: Buffer.concat(parts).length, produced: 45 });
    }
  } finally { WebAssembly.Instance = Instance; }
  assert(instances <= 1, `${instances} instances`);
});

test('nor do many small chunks hold it up', async () => {
  const one = Uint8Array.of(1); // a name without end, byte by byte
  const turns = await turnsIn(async () => {
    const { writer, reader } = quiet(inflateStream('gzip'));
    reader.read().catch(() => {});
    await soon(writer.write(Buffer.from([0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 0])));
    for (let i = 0; i < 3000; i++) await writer.write(one);
    await reader.cancel();
  });
  assert(turns >= 3 && turns <= 6, `${turns} turns for 3000 chunks, which count as 12 MiB`);
});

test('without a clock, the bytes alone say when the event loop has its turn', async () => {
  const { performance } = globalThis, { inflateStream: open, provide } = await (async () => {
    Object.defineProperty(globalThis, 'performance', { value: undefined, configurable: true, writable: true });
    try { return await import('../lib/zlibwasm.js?no clock'); } finally { globalThis.performance = performance; }
  })();
  provide(() => new WebAssembly.Module(module()));
  assert((await soon(collect(source(compressed.zlib, 997).pipeThrough(open('zlib'))))).equals(plain));
});

test('a step that has waited for its turn is taken by whoever calls it, and only one for each read', async () => {
  const { inflateStream: open, provide } = await import('../lib/zlibwasm.js?no turn'), steps = [];
  const lane = { left: 0, free: () => false, wait(step) { steps.push(() => { const { left } = lane; step(); return left - lane.left; }); } };
  provide(() => new WebAssembly.Module(module()), [lane, lane]);
  const { writer, reader } = quiet(open('zlib'));
  writer.write(zlib.deflateSync(Buffer.alloc(2 ** 20))).catch(() => {});
  for (let n = 0; n < 3; n++) {
    const read = reader.read();
    for (; !steps.length;) await turn();
    assert(steps.shift()() > 0, 'nothing was done in the turn');
    assert((await soon(read)).value.length > 0);
    for (let i = 0; i < 3; i++) await turn();
    assert.equal(steps.length, 0, 'a step that nobody asked for');
  }
  await reader.cancel();
  // and none for a stream that has been given up since: it would take an inflater that nobody gives back
  const { Instance } = WebAssembly, two = quiet(open('zlib'));
  two.writer.write(compressed.small).catch(() => {});
  two.reader.read().catch(() => {});
  for (; !steps.length;) await turn();
  await two.reader.cancel();
  let instances = 0;
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); instances++; } };
  try { assert.equal(steps.shift()(), 0); } finally { WebAssembly.Instance = Instance; }
  assert.equal(instances, 0);
});

test('a stream whose input ends too early gives its inflater back', async () => {
  const { Instance } = WebAssembly;
  let instances = 0;
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); instances++; } };
  try { for (let i = 0; i < 40; i++) await assert.rejects(soon(collect(source(compressed.zlib.subarray(0, 100)).pipeThrough(inflateStream('zlib')))), failsWith('TRUNCATED')); } finally { WebAssembly.Instance = Instance; }
  assert(instances <= 1, `${instances} instances`);
});

test('a stream that has had no input yet holds no inflater', async () => {
  const { Instance } = WebAssembly;
  let instances = 0;
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); instances++; } };
  try {
    const all = Array.from({ length: 60 }, () => quiet(inflateStream('zlib')));
    for (const { reader } of all) reader.read().catch(() => {});
    await turn();
    assert(instances <= 1, `${instances} instances for streams without input`);
    await Promise.all(all.map(({ writer }) => writer.write(compressed.zlib.subarray(0, 1))));
    assert(instances >= 40);
    await Promise.all(all.map(({ reader }) => reader.cancel()));
  } finally { WebAssembly.Instance = Instance; }
});

test('a turn that cannot be had is an error, and not the end of the output', async () => {
  const broken = new Error('no more turns'), refuse = () => { throw broken; };
  await having({ setImmediate: refuse }, async () => {
    const { writer, reader, result } = quiet(inflateStream('zlib'));
    writer.write(zlib.deflateSync(Buffer.alloc(2 ** 24))).catch(() => {});
    await assert.rejects((async () => { while (!(await reader.read()).done); })(), broken);
    await assert.rejects(result, broken);
  });
});

test('works where a WritableStream has no signal, too', async () => {
  const { WritableStream } = globalThis, reason = new Error('enough');
  globalThis.WritableStream = class extends WritableStream { constructor(sink) { super({ ...sink, start: (controller) => sink.start({ error: (e) => controller.error(e) }) }); } };
  let one, two, three;
  try { [one, two, three] = [inflateStream('zlib'), quiet(inflateStream('zlib')), quiet(inflateStream('zlib'))]; } finally { globalThis.WritableStream = WritableStream; }
  assert((await soon(collect(source(compressed.zlib, 997).pipeThrough(one)))).equals(plain));
  two.writer.write(compressed.zlib.subarray(0, 9)).catch(() => {});
  two.reader.read().catch(() => {}); // or `abort` would wait for the write, and that for a reader
  await soon(two.writer.abort(reason));
  await assert.rejects(soon(two.result), reason);
  await assert.rejects(soon(three.writer.write('no chunk')), TypeError);
  await assert.rejects(soon(three.result), TypeError);
});

test('what is no chunk spoils a stream, but not one that is over, and whoever gives up in the same moment hears one story', async () => {
  const over = quiet(inflateStream('zlib', { onTrailing() {} }));
  over.writer.write(compressed.small).catch(() => {});
  assert.equal(Buffer.from((await soon(over.reader.read())).value).toString(), 'small');
  assert((await soon(over.reader.read())).done);
  await assert.rejects(soon(over.writer.write('no chunk')), TypeError);
  assert.deepEqual(await over.result, { consumed: compressed.small.length, produced: 5 });
  for (const end of ['cancel', 'abort']) for (let wait = 0; wait < 6; wait++) {
    const { writer, reader, result } = quiet(inflateStream('zlib')), reason = new Error('enough'), hear = (promise) => soon(promise).then(() => assert.fail('no error'), (error) => error);
    await turn();
    const writing = hear(writer.write('no chunk'));
    for (let i = 0; i < wait; i++) await null;
    (end === 'cancel' ? reader.cancel(reason) : writer.abort(reason)).catch(() => {});
    const all = [await writing, await hear(result), await hear(writer.closed)];
    assert(all.every((error) => error === all[0]), `${end} after ${wait} microtasks: ${all}`);
    if (!wait) assert.equal(all[0], reason, 'it failed on the stack of whoever wrote, which may be nearly used up');
  }
});

/**
 * Runs something in the event loop of a browser, one that takes a message whenever there is one, before any timer: WebKit's,
 * in a worker. Or the timers do not come at all, as in a page that nobody looks at. Or the first `lost` messages do not, or none, or there are none.
 */
function inBrowser(run, { timers = true, lost = 0, channel = true, document } = {}) {
  const { setImmediate } = globalThis, messages = [], due = [];
  const sound = channel && !lost;
  let open = 0, came = 0, fired = 0;
  class MessageChannel { constructor() { assert.equal(open++, 0, 'two messages on their way'); } port1 = { onmessage() {}, close() { open--; } }; port2 = { postMessage: () => { if (lost-- <= 0) messages.push(() => this.port1.onmessage()); } }; }
  return having({ setImmediate: undefined, setTimeout: (fn) => { assert(!due.includes(fn), 'two timers of the same kind'); due.push(fn); }, MessageChannel: channel ? MessageChannel : undefined, document }, () => clocked(0, async () => {
    let over = false;
    const running = run().finally(() => { over = true; });
    for (let idle = 0; ; idle++) {
      await new Promise((resolve) => setImmediate(resolve)); // all that can happen without a task
      if (sound) assert(fired <= 2 + came / 8, `${fired} turns with a timer, which may be slow, and ${came} with a message`);
      if (over) { for (const fn of due.splice(0)) fn(); return running; }
      const message = messages.shift();
      if (message) { idle = 0; came++; } else if (timers && due.length) fired++; else if (idle > 1000) throw new Error('it waits, and nothing comes');
      (message ?? (timers ? due.shift() : undefined))?.();
    }
  }));
}

test('a timer stops a bomb, or several, where an event loop takes every message before any timer', async () => {
  for (const many of [1, 3]) {
    const sizes = Array(many).fill(0);
    await inBrowser(async () => {
      const pairs = sizes.map(() => quiet(gunzipStream()));
      for (const { writer } of pairs) writer.write(bomb).catch(() => {});
      setTimeout(() => { for (const { reader } of pairs) reader.cancel(); });
      await Promise.all(pairs.map(async ({ reader }, i) => { for (let next; !(next = await reader.read()).done;) sizes[i] += next.value.length; }));
    });
    const all = sizes.reduce((a, b) => a + b);
    assert(all < 40 * 2 ** 20, `${many} at once: ${all / 2 ** 20} MiB before the timer`);
    assert(Math.min(...sizes) > all / many / 2, 'one of them goes first');
  }
});

/** Reads some of the bomb. */
const some = async (size) => { const { writer, reader } = quiet(gunzipStream()); writer.write(bomb).catch(() => {}); for (let n = 0; n < size;) n += (await reader.read()).value.length; await reader.cancel(); };

test('streams do not wait for a timer in every turn, never in a hidden page, and all go on after it', async () => {
  await inBrowser(() => some(2 ** 24), { timers: false });
  await inBrowser(() => some(2 ** 28), { timers: false, document: { hidden: true } });
  await inBrowser(() => Promise.all([2 ** 26, 2 ** 26, 2 ** 26].map(some)));
});

test('a stream goes on if a message gets lost, as they do in WebKit when a page is left and comes back', async () => {
  for (const lost of [1, 3]) for (const many of [1, 3]) await inBrowser(() => Promise.all(Array(many).fill(2 ** 24).map(some)), { lost });
  await inBrowser(() => some(2 ** 24), { lost: Infinity });
  await inBrowser(() => some(2 ** 24), { channel: false });
});

test('limits that contradict each other fail as other limits do', async () => {
  const { reader, result } = quiet(inflateStream('zlib', { expectedSize: 10, maxOutput: 5 }));
  await assert.rejects(soon(reader.read()), failsWith('OUTPUT_LIMIT'));
  await assert.rejects(soon(result), failsWith('OUTPUT_LIMIT'));
});

test('a wrong argument is refused at once', () => {
  assert.throws(() => inflateStream('zlib', { onTrailing: [] }), TypeError);
  for (const options of [null, 5, 'zlib', { maxOuput: 5 }]) { assert.throws(() => inflateStream('zlib', options), TypeError); assert.throws(() => gunzipStream(options), TypeError); }
  assert.throws(() => gunzipStream({ expectedSize: 1 }), TypeError);
  assert.throws(() => inflateStream('deflate'), TypeError);
  assert.throws(() => inflateStream('zlib', { maxOutput: NaN }), RangeError);
  assert.throws(() => gunzipStream({ maxOutput: -1 }), RangeError);
});

test('a stream given up at any moment never touches the data of another', async () => {
  // What is given up may be waiting at any point, and go on for some microtasks
  // more. The inflater it had is by then at work for somebody else.
  const secret = zlib.deflateSync('the secret of A'), other = zlib.deflateSync('the text of B');
  for (const end of ['cancel', 'abort']) for (let ticks = 0; ticks < 8; ticks++) for (const victim of ['inflateSync', 'stream']) {
    const a = quiet(inflateStream('zlib'));
    a.reader.read().catch(() => {});
    await turn(); // now it waits for input
    a.writer.write(secret).catch(() => {});
    for (let i = 0; i < ticks; i++) await null;
    (end === 'cancel' ? a.reader.cancel() : a.writer.abort()).catch(() => {});
    let got;
    if (victim === 'stream') got = await soon(collect(source(other, 5).pipeThrough(inflateStream('zlib'))));
    else for (let i = 0; i < 8; i++, await null) { got = inflateSync(other, 'zlib').output; assert.equal(Buffer.from(got).toString(), 'the text of B'); }
    assert.equal(Buffer.from(got).toString(), 'the text of B', `${end} after ${ticks} microtasks`);
  }
});

test('nor while it lets the event loop go on', async () => {
  const empty = Buffer.alloc(5 * 13000); // blocks without output, see below
  for (let at = 0; at < empty.length; at += 5) empty.writeUInt16LE(0xffff, at + 3);
  const long = Buffer.alloc(10 * 65536, 'a long text '), data = zlib.deflateSync(long);
  for (let i = 0; i < 5; i++) {
    const a = quiet(inflateStream('raw')), parts = [];
    a.reader.read().catch(() => {});
    a.writer.write(empty).catch(() => {});
    await turn(); // now it is between two steps
    a.reader.cancel();
    const b = quiet(inflateStream('zlib')); // has the inflater of a
    b.writer.write(data).then(() => b.writer.close()).catch(() => {});
    for (let next; !(next = await soon(b.reader.read())).done;) { parts.push(next.value); await new Promise((resolve) => setTimeout(resolve, 1)); }
    assert(Buffer.concat(parts).equals(long));
  }
});

test('a write whose bytes have all been delivered has not failed, whenever the stream is given up', async () => {
  const chunk = Buffer.concat([zlib.deflateSync('one'), Buffer.from('two')]);
  let delivered = 0;
  // the clock stands still, or on a busy machine each of them would wait for a turn, and be given up before
  await clocked(0, async () => { for (const end of ['cancel', 'abort']) for (let ticks = 0; ticks < 16; ticks++) {
    await collect(source(compressed.small).pipeThrough(inflateStream('zlib'))); // if a turn is due, this one takes it
    const got = [], { writer, reader } = quiet(inflateStream('zlib', { onTrailing: (bytes) => { got.push(...bytes); } })), writing = writer.write(chunk).then(() => 'fine', () => 'failed');
    for (const reads of [reader.read(), reader.read()]) reads.catch(() => {});
    for (let i = 0; i < ticks; i++) await null;
    (end === 'cancel' ? reader.cancel() : writer.abort()).catch(() => {});
    const how = await soon(writing);
    if (got.length) { delivered++; assert.equal(how, 'fine', `${end} after ${ticks} microtasks`); }
  } });
  assert(delivered > 4 && delivered < 32, `${delivered}`);
});

test('a stream given up half way does not disturb the next', async () => {
  for (let i = 0; i < 20; i++) {
    const { writer, reader } = quiet(inflateStream('zlib'));
    writer.write(compressed.zlib).catch(() => {});
    await reader.read();
    reader.cancel();
    assert(Buffer.from(inflateSync(compressed.gzip, 'gzip').output).equals(plain));
    assert((await collect(source(compressed.raw, 5000).pipeThrough(inflateStream('raw')))).equals(plain));
  }
});

test('gunzipStream reads a whole file, as gunzipSync does', async () => {
  const pieces = [plain, Buffer.alloc(0), Buffer.from('b')], whole = Buffer.concat(pieces), member = zlib.gzipSync('hello');
  const file = Buffer.concat([...pieces.flatMap((p) => [zlib.gzipSync(p), Buffer.alloc(3)]), Buffer.alloc(1000)]);
  for (const size of [file.length, 4096, 7]) {
    const stream = gunzipStream();
    assert((await soon(collect(source(file, size).pipeThrough(stream)))).equals(whole));
    assert.deepEqual(await soon(stream.result), { consumed: file.length, produced: whole.length });
  }
  const outcomes = { TRUNCATED: member.subarray(0, 9), TRAILING_DATA: Buffer.from('?'), CORRUPT: Buffer.from([0x1f, 0, 0]) };
  for (const [code, after] of Object.entries(outcomes)) for (const size of [100, 1]) {
    await assert.rejects(soon(collect(source(Buffer.concat([member, after]), size).pipeThrough(gunzipStream()))), failsWith(code));
  }
  await assert.rejects(soon(collect(source(file).pipeThrough(gunzipStream({ maxOutput: whole.length - 1 })))), failsWith('OUTPUT_LIMIT'));
});
