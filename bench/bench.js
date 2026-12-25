// node bench/bench.js [--rounds=7]
// A quick look at the speed, and at the longest step, that needs nothing but this
// repository. The data is part of the Node binary itself, or generated: text and
// JSON are random words from a short list. For real files and other libraries see
// race/README.md; the README's comparisons come from there.
// Each figure is the best of several rounds, and the rounds alternate between
// the contenders, so that a slow spell of the machine hits all of them.
import os from 'node:os';
import zlib from 'node:zlib';
import { Inflater, inflateSync } from '../lib/index.js';
import { Bits, dynamicHeader } from '../tests/streams.js';
import { MiB, sources, workloads } from './workloads.js';

const rounds = Number(process.argv.find((a) => a.startsWith('--rounds='))?.slice(9) ?? 7);
const { r, text, executable } = sources();

function best(contenders) {
  const times = Object.fromEntries(Object.keys(contenders).map((name) => [name, Infinity]));
  for (let round = 0; round <= rounds; round++) for (const [name, run] of Object.entries(contenders)) {
    const start = performance.now();
    run();
    if (round) times[name] = Math.min(times[name], performance.now() - start); // the first round only warms up
  }
  return times;
}
const row = (cells, widths = [28, 13, 13, 13, 13, 13]) => console.log(cells.map((c, i) => (i ? String(c).padStart(widths[i]) : String(c).padEnd(widths[i]))).join(''));
const steps = new Inflater();
/** Inflate and verify the checksum, and drop the output. */
function inflateOnly(data, format) {
  steps.reset();
  steps.start(format);
  let at = steps.push(data);
  for (let state; (state = steps.step()) !== 'done';) if (state === 'input') at += steps.push(data.subarray(at));
  return steps.produced;
}

console.log(`Node ${process.version}, zlib ${process.versions.zlib}, ${os.cpus()[0].model}, best of ${rounds}\n`);

// ---- throughput --------------------------------------------------------------
const node = (format) => format === 'gzip' ? zlib.gunzipSync : zlib.inflateSync;
console.log('MiB of output per second, level 6, zlib format unless noted');
row(['', 'inflateSync', 'size given', 'Inflater', 'Node', 'Node, tuned']);
for (const { name, streams } of workloads()) {
  const small = streams.length > 1, bytes = streams.reduce((sum, { size }) => sum + size, 0);
  const all = (/** @type {(data: Buffer, size: number, format: 'zlib' | 'gzip') => any} */ inflate) => () => { for (const { data, size, format } of streams) inflate(data, size, format); };
  all((data, size, format) => { if (inflateOnly(data, format) !== size) throw new Error(name); })();
  const times = best({
    ours: all((data, size, format) => inflateSync(data, format)),
    sized: all((data, size, format) => inflateSync(data, format, { expectedSize: size })),
    steps: all((data, size, format) => inflateOnly(data, format)),
    node: all((data, size, format) => node(format)(data)),
    tuned: all((data, size, format) => node(format)(data, { chunkSize: small ? 1041 : size + 1 })), // one buffer that is large enough
  });
  if (small) console.log('\nThousands of streams per second, 40 to 1,039 bytes of output each');
  row([name, ...Object.values(times).map((ms) => (small ? streams.length / ms : bytes / MiB / ms * 1000).toFixed(0))]);
}

// ---- how long a step can take ---------------------------------------------------
// The last ones are made to be slow; no compressor writes such streams.
const fill = (bits, more) => { while (bits.length < 3 * 65536) more(bits); return bits.done(); };
const rare = Array(286).fill(0), few = Array(286).fill(0), far = Array(30).fill(0); // codes with 256 literals, one length and two distances of 15 bits
for (let i = 0; i < 256; i++) rare[i] = 15;
for (let i = 0; i < 7; i++) rare[256 + i] = i + 1;
for (let i = 0; i < 14; i++) few[i] = far[29 - i] = i + 1;
few[256] = few[257] = far[13] = far[14] = 15;
const emptyBlock = (bits) => { const [literal] = dynamicHeader(bits, 0, rare, far); bits.code(literal[256]); };
const slowCodes = (bits) => { // no telling which one is next, and only the short ones are in the first level
  const mixed = Array.from({ length: 286 }, (_, i) => [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 2, 3, 4][i] ?? (i < 273 ? 12 : i < 275 ? 5 : 0));
  const [literal] = dynamicHeader(bits, 0, mixed, [1, 1]);
  return fill(bits, () => bits.code(literal[r(2) ? r(14) : 17 + r(230)]));
};
const hostile = {
  'text': zlib.deflateRawSync(text(MiB)),
  'machine code': zlib.deflateRawSync(executable().subarray(0, MiB)),
  'empty blocks, fixed code': fill(new Bits(), (bits) => bits.put(0, 1).put(1, 2).put(0, 7)),
  'empty blocks, full tables': fill(new Bits(), emptyBlock),
  'blocks that just pay for $join': (() => { // each a bit longer than TRIAL in src/inflate.wat
    const short = Array.from({ length: 286 }, (_, i) => (i < 2 ? 2 : i < 4 ? 3 : i < 260 ? 10 : 0));
    return fill(new Bits(), (bits) => { const [literal] = dynamicHeader(bits, 0, short, Array(30).fill(0)); for (let i = 0; i < 150; i++) bits.code(literal[r(4)]); bits.code(literal[256]); });
  })(),
  'codes of 5 and 12 bits': slowCodes(new Bits()),
  'full tables, then such codes': (() => { const bits = new Bits(); for (let i = 0; i < 54; i++) emptyBlock(bits); return slowCodes(bits); })(),
  'literals of 15 bits': (() => { const bits = new Bits(), [literal] = dynamicHeader(bits, 0, rare, far); return fill(bits, () => bits.code(literal[r(256)])); })(),
  'matches of 15 + 15 bits': (() => {
    const bits = new Bits(), [literal, distance] = dynamicHeader(bits, 0, few, far);
    for (let i = 0; i < 1000; i++) bits.code(literal[0]);
    return fill(bits, () => bits.code(literal[257]).code(distance[13]).put(r(32), 5));
  })(),
};
console.log('\nThe longest single step with the default budget, in microseconds: the least of 30 passes, so once warm');
for (const [name, data] of Object.entries(hostile)) {
  let slowest = Infinity;
  for (let round = 0; round < 30; round++) {
    let most = 0;
    steps.reset();
    steps.start('raw');
    let at = steps.push(data);
    for (;;) {
      const start = performance.now(), state = steps.step();
      most = Math.max(most, performance.now() - start);
      if (state === 'done' || (state === 'input' && at === data.length)) break;
      if (state === 'input') at += steps.push(data.subarray(at));
    }
    slowest = Math.min(slowest, most);
  }
  row([name, (slowest * 1000).toFixed(0)]);
}

const count = 200, start = performance.now(), many = Array.from({ length: count }, () => new Inflater());
console.log(`\nnew Inflater(): ${((performance.now() - start) / count * 1000).toFixed(0)} microseconds, ${many[0].memory.length / 1024} KiB`);
