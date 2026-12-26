// node bench/race/race.js --corpus=DIR [--libs=DIR] [--only=NAME,...] [--piece=BYTES] [--level=6] [--rounds=5] [--processes=3] [--streams] [--held-back] [--each] [--save=DIR]
// Races this library against others, on the files that corpus.js fetches. The
// others come from a folder outside this repository; README.md says how to fill
// it, and has the results. Without --libs there is only Node's own zlib.
//
// Each file is compressed with Node's zlib, whole or in pieces. Every contender
// has to return the right bytes once before a clock runs, or the right number of
// them where the output is not kept. Each round has a new order, and the garbage
// is collected before each turn, so that nobody pays for somebody else's. A figure
// is the best of the rounds in a process, and the median over the processes.
// A turn is at least 16 MiB of output: small files are inflated many times.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { Inflater, gunzipSync, inflateStream, inflateSync } from '../../lib/index.js';
import { files, heldBack } from './corpus.js';

const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;
const corpus = option('corpus'), libs = option('libs'), piece = Number(option('piece', 0)), level = Number(option('level', 6)), rounds = Number(option('rounds', 5)), processes = Number(option('processes', 3));
const names = option('only', Object.keys(process.argv.includes('--held-back') ? heldBack : files).join(',')).split(','), MiB = 2 ** 20;
if (!corpus) { console.error('usage: node bench/race/race.js --corpus=DIR [--libs=DIR] ..., see the top of the file'); process.exit(1); }

/**
 * What takes `data`, which expands to `size` bytes, and returns these; or only their number, where the output is made and checked and
 * then written over. @typedef {(data: Buffer, size: number) => any} Inflate
 */
const limit = 2 ** 26; // more than the largest file

const steps = new Inflater();
function drive(data, format) {
  steps.reset();
  steps.start(format);
  let at = steps.push(data);
  for (let state; (state = steps.step()) !== 'done';) if (state === 'input') at += steps.push(data.subarray(at));
  return steps.produced;
}
const warm = Buffer.alloc(limit, 1);
function intoWarm(data) { // where the output ends up is up to the caller of `step`
  steps.reset();
  steps.start('zlib');
  let at = steps.push(data), to = 0;
  for (;;) {
    const state = steps.step(), { output } = steps;
    warm.set(output, to);
    to += output.length;
    if (state === 'done') return to;
    if (state === 'input') at += steps.push(data.subarray(at));
  }
}
/** @type {Record<string, Record<string, Inflate>>} */
const whole = {
  'size not known': {
    'zlibwasm': (data) => inflateSync(data, 'zlib', { maxOutput: limit }).output,
    'node:zlib': (data) => zlib.inflateSync(data),
    'node:zlib, 1 MiB chunks': (data) => zlib.inflateSync(data, { chunkSize: MiB }),
  },
  'size known': { // one buffer of the right size from the start
    'zlibwasm': (data, size) => inflateSync(data, 'zlib', { maxOutput: limit, expectedSize: size }).output,
    'node:zlib': (data, size) => zlib.inflateSync(data, { chunkSize: Math.max(64, size + 1) }),
  },
  'into a buffer that is there already': { 'zlibwasm': intoWarm }, // one buffer for all files; the others make it in WebAssembly's memory
  'gzip, whole file': { // the size is in the last four bytes: Node and pako don't use that
    'zlibwasm': (data) => gunzipSync(data, { maxOutput: limit }),
    'node:zlib': (data) => zlib.gunzipSync(data),
    'node:zlib, size given': (data, size) => zlib.gunzipSync(data, { chunkSize: Math.max(64, size + 1) }),
  },
  'gzip in steps of 64 KiB, output not kept': { 'zlibwasm': (data) => drive(data, 'gzip') },
};
const joined = async (readable, size) => { const all = Buffer.allocUnsafeSlow(size); let at = 0; for await (const chunk of readable) { all.set(chunk, at); at += chunk.length; } return all; };
const chunks = function* (data) { for (let at = 0; at < data.length; at += 65536) yield data.subarray(at, at + 65536); };
const nodeStream = (data, options) => { const s = zlib.createInflate(options); for (const chunk of chunks(data)) s.write(chunk); s.end(); return s; };
/** @type {Record<string, Record<string, Inflate>>} */
const streams = {
  'one stream, input in chunks of 64 KiB': {
    'zlibwasm': (data, size) => joined(ReadableStream.from(chunks(data)).pipeThrough(inflateStream('zlib')), size),
    'DecompressionStream': (data, size) => joined(ReadableStream.from(chunks(data)).pipeThrough(new DecompressionStream('deflate')), size),
    'createInflate': (data, size) => joined(nodeStream(data), size),
    'createInflate, 1 MiB': (data, size) => joined(nodeStream(data, { chunkSize: MiB }), size),
  },
};
// Node's streams work on other threads, up to four at a time, and zlibwasm on the caller's. The speed is that of all eight together.
streams['eight streams at once'] = Object.fromEntries(Object.entries(streams['one stream, input in chunks of 64 KiB']).map(([who, one]) => [who, async (data, size) => (await Promise.all(Array.from({ length: 8 }, () => one(data, size))))[7]]));
const times8 = (group) => (group.startsWith('eight') ? 8 : 1);

const versions = [`Node ${process.version}`, `its zlib ${process.versions.zlib}`];
function library(name) {
  const require = createRequire(path.resolve(libs, 'x.js'));
  try {
    const found = require(name);
    versions.push(`${name} ${JSON.parse(fs.readFileSync(path.join(libs, 'node_modules', name, 'package.json'), 'utf8')).version}`);
    return found.default ?? found;
  } catch (error) { console.error(`without ${name}: ${/** @type {Error} */ (error).message.split('\n')[0]}`); }
}
/** libdeflate or zlib, built from wasm.c @param {string} file */
function fromC(file) {
  const { exports: e } = /** @type {{ exports: any }} */ (new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(file))));
  e.init();
  let from = 0, to = 0, inSize = 0, outSize = 0;
  const run = (data, size) => {
    if (data.length > inSize) from = e.alloc(inSize = data.length);
    if (size > outSize) to = e.alloc(outSize = size);
    new Uint8Array(e.memory.buffer).set(data, from);
    if (e.zlib(from, data.length, to, size) !== size) throw new Error(file);
    return size;
  };
  return { run, copy: (data, size) => { run(data, size); const out = Buffer.allocUnsafeSlow(size); out.set(new Uint8Array(e.memory.buffer, to, size)); return out; } };
}
/** Blood's std.compress, built from blood/zrace.blood @param {string} file */
function fromBlood(file) {
  let taken = [0, 0], input = 0, room = 0;
  const { exports: e } = /** @type {{ exports: any }} */ (new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(file)), { env: { zr_emit: (at, n) => { taken = [at >>> 0, n >>> 0]; } } }));
  e.__wasm_call_ctors?.();
  const state = e.zr_zlib_new();
  const put = (data) => { // one input buffer, kept from stream to stream
    if (data.length > room) { if (room) e.blood_free(input, room); room = Math.max(65536, data.length); input = e.blood_alloc(room, 16) >>> 0; }
    new Uint8Array(e.memory.buffer).set(data, input);
  };
  const made = (n) => { if (n === -1n) throw new Error('Blood refuses a sound stream'); return Number(n); };
  const output = () => { const out = Buffer.allocUnsafeSlow(taken[1]); out.set(new Uint8Array(e.memory.buffer, taken[0], taken[1])); return out; }; // as zlibwasm does: not filled with zeros first
  const zlibStream = (data, size, known) => { put(data); return made(e.zr_zlib(state, input, data.length, BigInt(size), known)); };
  return {
    known: (data, size) => { zlibStream(data, size, 1); return output(); },
    unknown: (data) => { zlibStream(data, limit, 0); return output(); },
    run: (data, size) => zlibStream(data, size, 1),
    gzip: (data) => { put(data); made(e.zr_gzip(state, input, data.length, BigInt(limit))); return output(); },
    steps: (data) => {
      const decoder = e.zr_gzip_new(), none = data.subarray(0, 0);
      let total = 0;
      const step = (chunk, last) => { if (chunk.length) put(chunk); const n = made(e.zr_gzip_step(decoder, input, chunk.length, 65536n, last)); total += n; return n; };
      for (const chunk of chunks(data)) { step(chunk, 0); while (step(none, 0)); }
      while (step(none, 1));
      e.zr_gzip_free(decoder);
      return total;
    },
  };
}
const bare = (buffer) => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length);
if (libs) {
  const pako = library('pako'), fflate = library('fflate'), gmod = library('@gmod/inflate');
  if (pako) {
    whole['size not known']['pako'] = (data) => pako.inflate(data);
    whole['size known']['pako'] = (data, size) => { // `pako.inflate` would copy its only chunk once more
      const inflate = new pako.Inflate({ chunkSize: size });
      let out;
      inflate.onData = (chunk) => { out = chunk; };
      if (!inflate.push(data, true)) throw new Error(inflate.msg);
      return out;
    };
    whole['gzip, whole file']['pako'] = (data) => pako.ungzip(data);
  }
  if (fflate) { // verifies no checksum, and is faster on a plain Uint8Array than on a Buffer
    whole['size not known']['fflate'] = (data) => fflate.unzlibSync(bare(data));
    whole['size known']['fflate'] = (data, size) => fflate.unzlibSync(bare(data), { out: bare(Buffer.allocUnsafeSlow(size)) });
    whole['gzip, whole file']['fflate'] = (data) => fflate.gunzipSync(bare(data));
  }
  // libdeflate as published for browsers: raw deflate, so no checksum to verify
  if (gmod) whole['size known']['@gmod/inflate'] = (data, size) => gmod.inflateRaw(data.subarray(2, -4), size);
  for (const file of fs.readdirSync(libs).filter((name) => name.endsWith('.wasm'))) {
    const name = `${file.slice(0, -5)}, in Wasm`, at = path.join(libs, file);
    if (file.startsWith('blood')) {
      const blood = fromBlood(at);
      whole['size not known'][name] = blood.unknown;
      whole['size known'][name] = blood.known;
      whole['into a buffer that is there already'][name] = blood.run;
      whole['gzip, whole file'][name] = blood.gzip;
      whole['gzip in steps of 64 KiB, output not kept'][name] = blood.steps;
    } else { const c = fromC(at); whole['size known'][name] = c.copy; whole['into a buffer that is there already'][name] = c.run; }
  }
}

if (process.argv.includes('--child')) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const speeds = {}, collect = /** @type {() => void} */ (/** @type {any} */ (globalThis).gc);
  for (const name of names) {
    const plain = fs.readFileSync(path.join(corpus, name)), parts = [];
    if (piece) for (let at = 0; at + piece <= Math.min(plain.length, 8 * MiB); at += piece) parts.push(plain.subarray(at, at + piece)); else parts.push(plain);
    const bytes = parts.reduce((sum, { length }) => sum + length, 0), packed = { zlib: parts.map((part) => zlib.deflateSync(part, { level })), gzip: parts.map((part) => zlib.gzipSync(part, { level })) };
    if (option('save')) fs.writeFileSync(path.join(option('save'), name), packed.zlib[0]); // for native.c
    for (const [group, contenders] of Object.entries(process.argv.includes('--streams') ? streams : whole)) {
      const data = group.startsWith('gzip') ? packed.gzip : packed.zlib, turns = Object.entries(contenders), times = turns.map(() => Infinity);
      for (const [who, inflate] of turns) for (const [i, part] of parts.entries()) {
        const out = await inflate(data[i], part.length);
        if (typeof out === 'number' ? out !== part.length : Buffer.compare(part, out)) throw new Error(`${who} gets ${name} wrong`);
      }
      const again = Math.max(1, Math.ceil(16 * MiB / bytes)); // a small file many times in a turn, as collecting garbage empties the processor's caches
      for (let round = 0; round <= rounds; round++) for (let order = turns.map((_, i) => i); order.length;) {
        const turn = order.splice(Math.floor(Math.random() * order.length), 1)[0], inflate = turns[turn][1];
        collect();
        const start = performance.now();
        for (let n = 0; n < again; n++) for (let i = 0; i < parts.length; i++) { const out = inflate(data[i], parts[i].length); if (out instanceof Promise) await out; }
        if (round) times[turn] = Math.min(times[turn], (performance.now() - start) / again); // the first round only warms up
      }
      turns.forEach(([who], i) => { ((speeds[group] ??= {})[who] ??= {})[name] = times8(group) * bytes / MiB / times[i] * 1000; });
    }
  }
  console.log(JSON.stringify(speeds));
} else {
  const runs = Array.from({ length: processes }, () => JSON.parse(execFileSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), ...process.argv.slice(2), '--child'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })));
  const median = (list) => { const s = list.toSorted((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }, mean = (list) => Math.exp(list.reduce((sum, v) => sum + Math.log(v), 0) / list.length);
  const row = (first, cells) => console.log(first.padEnd(26) + cells.map((c) => (typeof c === 'number' ? c.toFixed(c < 20 ? 2 : 0) : c.slice(0, 8)).padStart(9)).join(''));
  console.log(`${versions.join(', ')}; ${os.cpus()[0].model}, ${process.arch}; level ${level}, ${piece ? `pieces of ${piece} bytes` : 'whole files'}; median of ${processes} processes, best of ${rounds} rounds`);
  const twelve = names.filter((name) => !name.endsWith('.json')), silesia = twelve.length === 12 && names.length > 12;
  const means = (values) => [mean(values), ...(silesia ? [mean(values.filter((_, i) => twelve.includes(names[i])))] : [])];
  for (const [group, contenders] of Object.entries(runs[0])) {
    console.log(`\n${group}: MiB of output per second, and how many times as fast zlibwasm is`);
    row('', [...names, 'mean', ...(silesia ? ['Silesia'] : []), 'worst', 'best']);
    const speed = (who, name) => median(runs.map((run) => run[group][who][name]));
    for (const who of Object.keys(contenders)) {
      const list = names.map((name) => speed(who, name));
      row(who, [...list, ...means(list)]);
      if (who === 'zlibwasm') continue;
      const ratios = names.map((name) => median(runs.map((run) => run[group].zlibwasm[name] / run[group][who][name])));
      row('', [...ratios, ...means(ratios), Math.min(...ratios), Math.max(...ratios)]);
      if (process.argv.includes('--each')) runs.forEach((run, i) => row(`  process ${i + 1}`, names.map((name) => run[group].zlibwasm[name] / run[group][who][name])));
    }
  }
}
