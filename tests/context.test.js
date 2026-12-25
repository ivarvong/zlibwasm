// In whose name code runs. A server keeps the user or the trace of a request in an AsyncLocalStorage, so all that a request has put in
// front of a stream or behind it must run in the context of that request, also when the streams of many share a turn of the event loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import zlib from 'node:zlib';
import { gunzipStream, inflateStream } from '../lib/index.js';
import { random } from './streams.js';

const r = random(11), who = new AsyncLocalStorage(), text = (size) => Buffer.from(r.bytes(size / 2).toString('hex'));
const sizes = [2000, 200000, 'Bun' in globalThis ? 1000000 : 5000000], bodies = sizes.map(text).map((plain) => ({ gzip: zlib.gzipSync(plain, { level: 1 }), deflate: zlib.deflateSync(plain, { level: 1 }) })); // the last ones change lanes

/** What a request does with a stream. `saw` says that a piece of its code has run. */
const ways = {
  async pipeThrough({ gzip }, saw) { await source(gzip, saw).pipeThrough(gunzipStream()).pipeThrough(between(saw)).pipeTo(sink(saw)); },
  async pipeTo({ gzip }, saw) { const { readable, writable, result } = gunzipStream(); await Promise.all([source(gzip, saw).pipeTo(writable), readable.pipeTo(sink(saw)), result.then(() => saw('result'))]); },
  async read({ gzip }, saw) { const reader = source(gzip, saw).pipeThrough(gunzipStream()).getReader(); while (!(await reader.read()).done) saw('read'); },
  async trailing({ deflate }, saw) {
    const { readable, writable } = inflateStream('zlib', { onTrailing: () => saw('onTrailing') });
    await Promise.all([source(Buffer.concat([deflate, Buffer.from('more')]), saw, Infinity).pipeTo(writable).catch(() => saw('the writable side is over')), readable.pipeTo(sink(saw))]);
  },
  async damaged({ gzip }, saw) {
    const bad = Uint8Array.from(gzip), stream = gunzipStream();
    bad[bad.length - 6] ^= 1;
    stream.result.catch(() => saw('result, an error'));
    await assert.rejects(source(bad, saw).pipeThrough(stream).pipeThrough(between(saw)).pipeTo(sink(saw)), { code: 'CORRUPT' });
  },
  async refused({ gzip }, saw) { await assert.rejects(source(gzip, saw).pipeThrough(gunzipStream()).pipeTo(sink(saw, () => { throw new Error('full'); })), /full/); },
  async stopped({ gzip }, saw) { const stop = new AbortController(); await source(gzip, saw).pipeThrough(gunzipStream()).pipeTo(sink(saw, () => stop.abort()), { signal: stop.signal }).catch(() => saw('stopped')); },
};
const source = (data, saw, size = 65536) => {
  let at = 0;
  return new ReadableStream({ pull(controller) { saw('pull'); if (at >= data.length) controller.close(); else controller.enqueue(Uint8Array.prototype.slice.call(data, at, at += size)); }, cancel() { saw('cancel'); } }, { highWaterMark: 0 });
};
const between = (saw) => new TransformStream({ transform(chunk, controller) { saw('transform'); controller.enqueue(chunk); }, flush() { saw('flush'); } });
const sink = (saw, then = () => {}) => new WritableStream({ write() { saw('write'); then(); }, close() { saw('close'); }, abort() { saw('abort'); } });

for (const [what, some] of [['small and large', [0, 1, 2]], ['small ones only', [0]]]) test(`whatever a request has before or behind a stream runs in its own context: ${what}`, async () => {
  const bomb = zlib.gzipSync(Buffer.alloc(2 ** 26)), wrong = new Set(), seen = new Set();
  // They use up each turn, in both lanes, so that nearly all steps have to wait for one.
  const bombs = Array.from({ length: 8 }, (_, i) => who.run(`bomb ${i}`, () => {
    const { readable, writable } = gunzipStream(), writer = writable.getWriter(), reader = readable.getReader();
    for (const promise of [writer.closed, reader.closed]) promise.catch(() => {});
    (async () => { for (;;) await writer.write(bomb); })().catch(() => {});
    (async () => { while (!(await reader.read()).done); })().catch(() => {});
    return reader;
  }));
  const requests = Object.entries(ways).flatMap(([name, way]) => Array.from({ length: 'Bun' in globalThis ? 6 : 12 }, (_, i) => {
    const id = `${name} ${i}`;
    return who.run(id, () => way(bodies[some[i % some.length]], (/** @type {string} */ code) => { seen.add(code); if (who.getStore() !== id) wrong.add(`${code} of ${name}`); }));
  }));
  await Promise.all(requests);
  for (const reader of bombs) reader.cancel();
  assert.deepEqual([...wrong], []);
  for (const code of ['transform', 'flush', 'write', 'close', 'abort', 'pull', 'cancel', 'read', 'result', 'result, an error', 'onTrailing', 'stopped']) assert(seen.has(code), `nothing ran for ${code}`);
});

test('no turn is taken in the name of a request that is long over, however many wait', async () => {
  // The library asks for the time in each step, and that is where one can see in whose name it is taken.
  const { performance } = globalThis, own = Object.getOwnPropertyDescriptor(performance, 'now'), now = performance.now.bind(performance), here = new Set(), late = new Map(), bomb = zlib.gzipSync(Buffer.alloc(2 ** 26));
  let steps = 0;
  Object.defineProperty(performance, 'now', { configurable: true, writable: true, value() { steps++; const id = who.getStore(); if (!here.has(id)) late.set(id, (late.get(id) ?? 0) + 1); return now(); } });
  try {
    // one after the other they give up, so that there is always somebody who waits
    await Promise.all(Array.from({ length: 120 }, (_, id) => who.run(id, async () => {
      here.add(id);
      const reader = new Blob([bomb]).stream().pipeThrough(gunzipStream()).getReader();
      for (let i = 0; i <= id; i++) await reader.read();
      await reader.cancel();
      here.delete(id);
    })));
  } finally { if (own) Object.defineProperty(performance, 'now', own); else delete performance.now; }
  assert(steps > 10000, `${steps}`);
  assert(Math.max(0, ...late.values()) < 200, JSON.stringify([...late])); // it may have asked for one more turn
});
