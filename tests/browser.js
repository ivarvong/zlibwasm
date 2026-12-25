// The part of the tests that a browser can run: the small worlds of tests/worlds.js against
// tests/rfc.js, and the streams against the browser's own. For tests/browser.html, which
// runs it in a worker, and then the streams once more on the page itself.
import { InflateError, Inflater, adler32, crc32, gunzipStream, inflateStream, inflateSync } from '../lib/index.js';
import * as rfc from './rfc.js';
import { random } from './rfc-encode.js';

// what tests/worlds.js wants of Node's Buffer
globalThis.Buffer ??= {
  compare: (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; },
  concat: (parts) => { const all = new Uint8Array(parts.reduce((n, part) => n + part.length, 0)); let at = 0; for (const part of parts) { all.set(part, at); at += part.length; } return all; },
  from: (bytes) => { const copy = Uint8Array.from(bytes); copy.toString = () => copy.reduce((hex, byte) => hex + byte.toString(16).padStart(2, '0'), ''); return copy; },
};
const { Judge, worlds } = await import('./worlds.js');
const { compare, concat } = Buffer;

const WORLDS = {
  'every string of up to 2 bytes, bare': () => worlds.strings({ bytes: 2 }),
  'the same after a zlib header': () => worlds.zlibStrings({ bytes: 2 }),
  'the same after a gzip header': () => worlds.gzipStrings({ bytes: 2 }),
  'every pattern of 16 bits in the fixed code': () => worlds.fixed({ bits: 16 }),
  'headers': () => worlds.headers({ step: 17 }),
  'codes of code lengths': () => worlds.codeLengthCodes({ longest: 4 }),
  'every code of 5 symbols with up to 5 bits': () => worlds.fewSymbols({ longest: 5 }),
  'complete codes, and spoilt ones': () => worlds.completeCodes({ most: 11 }),
  'every length with every distance': () => worlds.symbols({}),
  'every cut and every turned bit': () => worlds.cuts({ streams: 12 }),
  'long streams': () => worlds.long({ streams: 60 }),
  'unusual streams, sound and damaged': () => worlds.random({ streams: 4000 }),
};

const fail = (what) => { throw new Error(what); };
const collect = async (readable) => { const parts = []; for (const reader = readable.getReader(); ;) { const { value, done } = await reader.read(); if (done) return concat(parts); parts.push(value); } };
const through = (data, pair) => { const writer = pair.writable.getWriter(); writer.write(data).catch(() => {}); writer.close().catch(() => {}); return collect(pair.readable); };
/** text of `n` bytes that is neither all alike nor all noise */
const text = (n) => { const r = random(n), plain = new Uint8Array(n); for (let i = 0; i < n; i++) plain[i] = i > 200 && r(5) ? plain[i - 1 - r(200)] : 97 + r(26); return plain; };

const STREAMS = {
  async 'what this browser compresses, in one go and as a stream'() {
    let streams = 0;
    for (const [format, name] of [['zlib', 'deflate'], ['gzip', 'gzip'], ['raw', 'deflate-raw']]) for (const n of [0, 1, 1000, 65536, 300000]) {
      const plain = text(n), data = await through(plain, new CompressionStream(name)), more = concat([data, text(9)]), trailing = [];
      const { output, consumed } = inflateSync(more, format);
      if (compare(output, plain) || consumed !== data.length) fail(`${name}, ${n} bytes: ${output.length} bytes from ${consumed} of ${data.length}`);
      if (compare(await through(more, inflateStream(format, { onTrailing: (bytes) => { trailing.push(bytes); } })), plain) || compare(concat(trailing), text(9))) fail(`${name}, ${n} bytes, as a stream`);
      const reason = await through(data.with(-1, data.at(-1) ^ 1).subarray(0, n % 2 ? -2 : undefined), inflateStream(format)).then(() => 'none', (error) => error.code);
      if (format !== 'raw' && reason !== (n % 2 ? 'TRUNCATED' : 'CORRUPT')) fail(`${name}, ${n} bytes, damaged: ${reason}`);
      streams += 3;
    }
    return { streams };
  },
  async 'checksums, by the bit and by the vector'() {
    for (const n of [0, 1, 31, 599, 600, 601, 5504, 5505, 70001]) { const data = text(n); if (crc32(data) !== rfc.crc32(data) >>> 0 || adler32(data) !== rfc.adler32(data) >>> 0) fail(`${n} bytes`); }
    return {};
  },
  async 'whatever a page can take a stream from, and pipe it through'() {
    const plain = text(300000), data = await through(plain, new CompressionStream('gzip')), pass = () => new TransformStream({ transform(chunk, controller) { controller.enqueue(chunk); } });
    const ways = {
      'a blob': () => new Blob([data]).stream(), 'a response': () => new Response(data).body, 'fetch': async () => (await fetch(URL.createObjectURL(new Blob([data])))).body,
      'a transform': () => new Blob([data]).stream().pipeThrough(pass()), 'a tee': () => new Blob([data]).stream().tee()[0],
      'nothing but views': () => new ReadableStream({ start(controller) { for (let at = 0; at < data.length; at += 997) controller.enqueue(new DataView(data.slice(at, at + 997).buffer)); controller.close(); } }),
    };
    for (const [name, from] of Object.entries(ways)) {
      if (compare(await collect((await from()).pipeThrough(gunzipStream())), plain)) fail(name);
      const pair = gunzipStream();
      if (compare(new Uint8Array(await (await Promise.all([new Response(pair.readable).arrayBuffer(), (await from()).pipeTo(pair.writable)]))[0]), plain) || (await pair.result).consumed !== data.length) fail(`${name}, with pipeTo and a response`);
    }
    const error = await collect(new Blob([data, 'x']).stream().pipeThrough(gunzipStream())).catch((e) => e);
    if (!(error instanceof InflateError) || error.code !== 'TRAILING_DATA') fail(`with an x behind it: ${error}`);
    return { streams: 2 * Object.keys(ways).length + 1 };
  },
  'a timer stops a bomb': () => stopped(1),
  'a timer stops eight bombs at once': () => stopped(8),
};

/** Several bombs of 31 GiB, and a timer of 100 ms that gives them up. */
async function stopped(many) {
  const member = await through(new Uint8Array(2 ** 24), new CompressionStream('gzip')), bomb = concat(Array(2000).fill(member)), readers = [];
  for (let i = 0; i < many; i++) { const { readable, writable } = gunzipStream(), writer = writable.getWriter(); writer.closed.catch(() => {}); writer.write(bomb).catch(() => {}); readers.push(readable.getReader()); }
  const start = performance.now();
  let size = 0, last = start, pause = 0, fired = 0;
  const stop = () => { if (!fired) fired = performance.now() - start; for (const reader of readers) reader.cancel(); };
  setTimeout(stop, 100);
  await Promise.all(readers.map(async (reader) => {
    for (let next; !(next = await reader.read()).done;) {
      const now = performance.now();
      size += next.value.length;
      pause = Math.max(pause, now - last);
      last = now;
      if (now - start > 10000 && !fired) { fired = Infinity; stop(); }
    }
  }));
  const what = `it fired ${fired === Infinity ? 'not at all in 10 s' : `${Math.round(fired - 100)} ms late`}, after ${Math.round(size / 2 ** 20)} MiB, and nothing came for ${Math.round(pause)} ms at most`;
  if (fired > 1100) fail(what);
  return { note: what };
}

/** MiB per second, and the longest step in ms, as well as a page may know the time. */
async function speed() {
  const plain = text(2 ** 23), data = await through(plain, new CompressionStream('deflate')), inflater = new Inflater();
  let best = Infinity, longest = 0;
  for (let round = 0; round < 12; round++) {
    const start = performance.now();
    inflater.reset();
    inflater.start('zlib');
    for (let at = 0, state; state !== 'done';) { at += inflater.push(data.subarray(at)); const from = performance.now(); state = inflater.step(); if (round > 5) longest = Math.max(longest, performance.now() - from); }
    best = Math.min(best, performance.now() - start);
  }
  return { note: `${Math.round(8000 / best)} MiB of output per second, longest step ${longest.toFixed(1)} ms` };
}

/** Runs the tests and tells `say` about each: { name, ok, ms, and streams, note or error }. On a page that has seen the others pass in a worker, only the streams. */
export async function suite(say, { where, worlds = true }) {
  const part = async (name, run) => { const start = performance.now(); let result; try { result = await run(); } catch (error) { result = { error: String(error?.message ?? error) }; } say({ name: `${where}: ${name}`, ok: !result.error, ms: Math.round(performance.now() - start), ...result }); };
  if (worlds) for (const [name, world] of Object.entries(WORLDS)) await part(name, () => {
    const judge = new Judge();
    for (const stream of world()) judge.check(...stream);
    if (judge.differences.length) fail(JSON.stringify(judge.differences.slice(0, 3)));
    return { streams: judge.count.streams };
  });
  for (const [name, run] of Object.entries(STREAMS)) await part(name, run);
  await part('speed, 8 MiB of text', speed);
}

if (typeof WorkerGlobalScope !== 'undefined') suite((result) => postMessage(result), { where: 'worker' }).then(() => postMessage('over'));
