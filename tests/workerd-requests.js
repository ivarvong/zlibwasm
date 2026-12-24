// A Worker in workerd under many random requests at once: bodies in random pieces, sound and broken, clients that read slowly or hang up,
// handlers that leave a stream where it is. Whoever stays to the end must get what its own data holds, or the error that Node reports of it, and nobody anything else.
//   node tests/workerd-requests.js --workerd=path [--seconds=60] [--seed=1] [--at-once=40] [--date=2026-12-17] [--flags=a,b] [--memory=128]
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { inflateSync } from '../lib/index.js';
import { compress, damage, random, randomPlain } from './streams.js';
import { serve } from './workerd.js';

const WORKER = `
import { gunzipStream, inflateStream, inflateSync } from './lib/index.js';
const drop = (promise) => { promise.catch(() => {}); };
const ways = {
  through: ({ body }, open) => new Response(body.pipeThrough(open())),
  identity: ({ body }, open) => new Response(body.pipeThrough(new IdentityTransformStream()).pipeThrough(open()).pipeThrough(new IdentityTransformStream())),
  file: ({ body }) => new Response(body.pipeThrough(gunzipStream())),
  text: async ({ body }, open) => new Response(await new Response(body.pipeThrough(open())).arrayBuffer()),
  tee({ body }, open, context) { const [a, b] = body.pipeThrough(open()).tee(); context.waitUntil(new Response(b).arrayBuffer().catch(() => {})); return new Response(a); },
  byob({ body }, open) {
    const { readable, writable } = open(), reader = body.getReader({ mode: 'byob' }), writer = writable.getWriter();
    drop((async () => { for (let buffer = new ArrayBuffer(999); ;) { const { value, done } = await reader.read(new Uint8Array(buffer)); if (done) break; await writer.write(value); buffer = value.buffer; } await writer.close(); })());
    return new Response(readable);
  },
  async trailing({ body }, open) {
    const rest = [], stream = open((bytes) => { rest.push(bytes); }), [output] = await Promise.all([new Response(stream.readable).arrayBuffer(), body.pipeTo(stream.writable)]);
    return new Response(new Blob([output, ...rest]), { headers: { consumed: (await stream.result).consumed, produced: output.byteLength } });
  },
  sync: async (request, open, context, format) => { const { output, consumed } = inflateSync(await request.arrayBuffer(), format); return new Response(output, { headers: { consumed } }); },
  unread({ body }, open) { drop(body.pipeTo(open().writable)); return new Response('left'); },
  async half({ body }, open) { const { readable, writable } = open(); drop(body.pipeTo(writable)); drop(readable.getReader().read()); await new Promise((resolve) => setTimeout(resolve, 1)); return new Response('left'); },
};
export class Room { fetch(request) { return handle(request, { waitUntil() {} }); } }
async function handle(request, context) {
  const { pathname, searchParams } = new URL(request.url), format = searchParams.get('format');
  try { return await ways[pathname.slice(1)](request, (onTrailing) => inflateStream(format, onTrailing ? { onTrailing } : {}), context, format); } catch (error) { return new Response(error.code ?? error.stack, { status: 400 }); }
}
export default { fetch: (request, env, context) => (new URL(request.url).searchParams.has('room') ? env.rooms.get(env.rooms.idFromName('one')).fetch(request) : handle(request, context)) };`;
const WAYS = ['through', 'through', 'identity', 'file', 'text', 'tee', 'byob', 'trailing', 'trailing', 'sync', 'unread', 'half'];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** One request. Resolves to { status, headers, body, whole }, or to undefined if the client gave up. */
function call(r, port, path, pieces) {
  const patience = r(6) ? Infinity : r(r.pick([1, 2, 1000, 100000])), slow = r(5) === 0;
  return new Promise((resolve, reject) => {
    const parts = [], request = http.request({ port, host: '127.0.0.1', path, method: 'POST', agent: false });
    const timer = setTimeout(() => { reject(new Error(`nothing more after ${size} bytes: ${path}, ${pieces.map((p) => p.length)}`)); request.destroy(); }, 30000);
    let size = 0, gone = false, response, error;
    const leave = () => { gone = true; request.destroy(); };
    const over = (whole) => { clearTimeout(timer); resolve(gone ? undefined : { status: response?.statusCode, headers: response?.headers, body: Buffer.concat(parts), whole, error }); };
    request.on('error', (reason) => { error = reason; over(false); });
    request.on('response', async (from) => {
      response = from;
      if (patience === 0) leave();
      try { for await (const part of from) { timer.refresh(); parts.push(part); size += part.length; if (size >= patience) leave(); if (slow && size < 1e6) await pause(r(4)); } over(from.complete); } catch { over(false); }
    });
    (async () => { for (const piece of pieces) { if (request.destroyed) return; request.write(piece); if (r(3)) await pause(r(4)); } if (patience > 1000 || r(2)) request.end(); else leave(); })();
  });
}

/** What becomes of the stream at the start of `data`: { output, consumed }, or nothing if it is broken. */
function verdict(data, format) { try { const { output, consumed } = inflateSync(data, format); return { output: Buffer.from(output.buffer), consumed }; } catch (error) { return { error: error.code }; } }

async function one(seed, port) {
  const r = random(seed), way = r.pick(WAYS), format = way === 'file' ? 'gzip' : r.pick(['zlib', 'gzip', 'raw']), plain = r(20) ? randomPlain(r, r.pick([10, 3000, 3000, 70000, 70000, 200000])) : Buffer.alloc(1e7, `${seed} `), sound = compress(r, plain, format);
  const broken = r(4) === 0, after = way === 'trailing' || way === 'sync' || r(8) === 0 ? r.bytes(r.pick([0, 1, 5000])) : Buffer.alloc(0), data = broken ? damage(r, sound) : sound;
  // cut at the end of the stream, or next to it, or not
  const ends = [data.length + r(3) - 1, ...Array.from({ length: r(6) }, () => r(data.length + 1))].filter((at) => at > 0 && r(4)).sort((a, b) => a - b), all = Buffer.concat([data, after]);
  const pieces = [0, ...ends].map((at, i, list) => all.subarray(at, list[i + 1])).filter((piece) => piece.length), got = await call(r, port, `/${way}?format=${format}${r(4) ? '' : '&room'}`, pieces);
  if (!got) return 'hung up';
  const { status, headers, body, whole, error } = got, want = verdict(all, format), text = `seed ${seed}, ${way}, ${format}, ${pieces.map((p) => p.length)}: ${error ?? status} ${body.length} bytes, ${body.subarray(0, 200)}`;
  if (way === 'unread' || way === 'half') { if (status !== undefined) assert.equal(status, 200, text); return way; }
  const exact = way === 'trailing' || way === 'sync', good = !want.error && (exact || want.consumed === all.length);
  if (!broken) assert(want.output.equals(plain));
  if (way === 'file' && (broken || after.length)) return 'files, not judged';
  if (good) {
    assert.equal(status, 200, text);
    assert(whole, text);
    assert(body.equals(way === 'trailing' ? Buffer.concat([want.output, all.subarray(want.consumed)]) : want.output), text);
    if (exact) assert.equal(Number(headers.consumed), want.consumed, text);
    return 'sound';
  }
  assert(!whole || status === 400, `ends as if it were sound: ${text}`);
  if (status === 400) assert.equal(String(body), want.error ?? 'TRAILING_DATA', text);
  return 'broken';
}

/** Requests until there were so many of them, or so many seconds have passed. Resolves to how many ended in which way. */
export async function campaign(workerd, { seed = 1, atOnce = 40, requests = Infinity, seconds = Infinity, memory = 128, more = {}, ...worker } = {}) {
  const first = seed * 1e6, end = Date.now() + seconds * 1000, count = { from: first, to: first };
  const server = await serve(workerd, {
    files: { 'main.js': WORKER, ...more }, memory, bindings: ['(name = "rooms", durableObjectNamespace = "Room")'],
    more: ', durableObjectNamespaces = [(className = "Room", uniqueKey = "room")], durableObjectStorage = (inMemory = void)', ...worker,
  });
  try {
    await Promise.all(Array.from({ length: atOnce }, async () => { while (count.to < first + requests && Date.now() < end) { const kind = await one(count.to++, server.port); count[kind] = (count[kind] ?? 0) + 1; } }));
    assert(!/memory pressure/.test(server.log()), 'the isolate ran out of memory');
  } finally { await server.stop(); }
  return count;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;
  const workerd = option('workerd', process.env.WORKERD), seconds = Number(option('seconds', 60));
  if (!workerd || !(seconds > 0)) throw new Error('usage: node tests/workerd-requests.js --workerd=path [--seconds=60] [--seed=1] [--at-once=40] [--date=2026-12-17] [--flags=a,b] [--memory=128]');
  console.log(JSON.stringify(await campaign(workerd, { seconds, seed: Number(option('seed', 1)), atOnce: Number(option('at-once', 40)), date: option('date'), flags: option('flags')?.split(',').filter(Boolean), memory: Number(option('memory', 128)) })));
}
