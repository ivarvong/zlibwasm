// inflateStream and gunzipStream: what comes out, how much is held in memory,
// and that everything settles however a stream ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { InflateError, crc32, gunzipStream, gunzipSync, inflateStream, inflateSync } from '../lib/index.js';
import { random } from './streams.js';

const r = random(6);
const plain = Buffer.concat([Buffer.from('All work and no play makes Jack a dull boy. '.repeat(5000)), r.bytes(100000)]);
const compressed = { zlib: zlib.deflateSync(plain), gzip: zlib.gzipSync(plain), raw: zlib.deflateRawSync(plain) };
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
  for (const [format, data] of Object.entries(compressed)) for (const size of [data.length, 4096, 997]) {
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

test('instances are used again, however a stream or a call ends, and four are kept', async () => {
  const { Instance, Module } = WebAssembly;
  let made = 0, compiled = 0;
  WebAssembly.Module = class extends Module { constructor(...args) { super(...args); compiled++; } };
  WebAssembly.Instance = class extends Instance { constructor(...args) { super(...args); made++; } };
  try {
    const open = (n) => Array.from({ length: n }, () => quiet(inflateStream('zlib')));
    const close = (streams) => Promise.all(streams.map(({ reader }) => reader.cancel()));
    await close(open(9)); // now four are idle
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
      await close(open(4));
    }
    assert.equal(made, 0);
    await close(open(9));
    assert.equal(made, 5);
    await close(open(9));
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

test('the event loop gets a turn for every 4 MiB, and no more often', async () => {
  // a turn is cheap in Node, but 4 ms in a browser: after every step it would be most of the time
  const real = globalThis.setImmediate, data = zlib.deflateSync(Buffer.alloc(2 ** 25)), { writer, reader } = quiet(inflateStream('zlib'));
  let turns = 0;
  globalThis.setImmediate = (...args) => { turns++; return real(...args); };
  try { writer.write(data).then(() => writer.close()).catch(() => {}); while (!(await soon(reader.read())).done); } finally { globalThis.setImmediate = real; }
  assert(turns >= 7 && turns <= 10, `${turns} turns for 32 MiB`);
});

test('nor do many small chunks hold it up', async () => {
  const real = globalThis.setImmediate, { writer, reader } = quiet(inflateStream('gzip')), one = Uint8Array.of(1); // a name without end, byte by byte
  let turns = 0;
  reader.read().catch(() => {});
  await soon(writer.write(Buffer.from([0x1f, 0x8b, 8, 8, 0, 0, 0, 0, 0, 0])));
  globalThis.setImmediate = (...args) => { turns++; return real(...args); };
  try { for (let i = 0; i < 3000; i++) await writer.write(one); } finally { globalThis.setImmediate = real; }
  assert(turns >= 3 && turns <= 30, `${turns} turns for 3000 chunks`);
  await reader.cancel();
});

test('where there is no setImmediate, a turn waits for a timer only if there are no messages either', async () => {
  const { setImmediate, setTimeout, MessageChannel } = globalThis, data = zlib.deflateSync(Buffer.alloc(2 ** 24));
  for (const channel of [MessageChannel, undefined]) {
    const { writer, reader } = quiet(inflateStream('zlib'));
    let timers = 0, size = 0;
    Object.assign(globalThis, { setImmediate: undefined, MessageChannel: channel, setTimeout(...args) { timers++; return setTimeout(...args); } });
    try { writer.write(data).then(() => writer.close()).catch(() => {}); for (let next; !(next = await reader.read()).done;) size += next.value.length; } finally { Object.assign(globalThis, { setImmediate, setTimeout, MessageChannel }); }
    assert.equal(size, 2 ** 24);
    if (channel) assert.equal(timers, 0); else assert(timers >= 3 && timers <= 6, `${timers} timers`);
  }
});

test('a turn that cannot be had is an error, and not the end of the output', async () => {
  const { setImmediate, scheduler } = /** @type {any} */ (globalThis), broken = new Error('no more turns'), refuse = () => { throw broken; }, { writer, reader, result } = quiet(inflateStream('zlib'));
  writer.write(zlib.deflateSync(Buffer.alloc(2 ** 24))).catch(() => {});
  Object.assign(globalThis, { setImmediate: refuse, scheduler: { wait: refuse } }); // the entry for Workers takes the second
  try { await assert.rejects((async () => { while (!(await reader.read()).done); })(), broken); } finally { Object.assign(globalThis, { setImmediate, scheduler }); }
  await assert.rejects(result, broken);
});

test('works where a WritableStream has no signal, too', async () => {
  const { WritableStream } = globalThis, reason = new Error('enough');
  globalThis.WritableStream = class extends WritableStream { constructor(sink) { super({ ...sink, start: (controller) => sink.start({ error: (e) => controller.error(e) }) }); } };
  let one, two;
  try { [one, two] = [inflateStream('zlib'), quiet(inflateStream('zlib'))]; } finally { globalThis.WritableStream = WritableStream; }
  assert((await soon(collect(source(compressed.zlib, 997).pipeThrough(one)))).equals(plain));
  two.writer.write(compressed.zlib.subarray(0, 9)).catch(() => {});
  two.reader.read().catch(() => {}); // or `abort` would wait for the write, and that for a reader
  await soon(two.writer.abort(reason));
  await assert.rejects(soon(two.result), reason);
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
  for (const end of ['cancel', 'abort']) for (let ticks = 0; ticks < 16; ticks++) {
    const got = [], { writer, reader } = quiet(inflateStream('zlib', { onTrailing: (bytes) => { got.push(...bytes); } })), writing = writer.write(chunk).then(() => 'fine', () => 'failed');
    for (const reads of [reader.read(), reader.read()]) reads.catch(() => {});
    for (let i = 0; i < ticks; i++) await null;
    (end === 'cancel' ? reader.cancel() : writer.abort()).catch(() => {});
    const how = await soon(writing);
    if (got.length) { delivered++; assert.equal(how, 'fine', `${end} after ${ticks} microtasks`); }
  }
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
