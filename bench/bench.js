// node bench/bench.js [--rounds=7]
// Every number in the README's performance section comes from here. The data is
// part of the Node binary itself, or generated, so there is nothing to fetch.
// Each figure is the best of several rounds, and the rounds alternate between
// the contenders, so that a slow spell of the machine hits all of them.
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { Inflater, inflateSync } from '../lib/index.js';
import { Bits, dynamicHeader, random } from '../tests/streams.js';

const rounds = Number(process.argv.find((a) => a.startsWith('--rounds='))?.slice(9) ?? 7), MiB = 2 ** 20;
const r = random(1);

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
/** Inflate and check, and look at the output without keeping it. */
function inflateOnly(data) {
  steps.reset();
  steps.start('zlib');
  let at = steps.push(data);
  for (let state; (state = steps.step()) !== 'done';) if (state === 'input') at += steps.push(data.subarray(at));
  return steps.produced;
}

console.log(`Node ${process.version}, zlib ${process.versions.zlib}, ${os.cpus()[0].model}, best of ${rounds}\n`);

// ---- throughput --------------------------------------------------------------
const WORDS = 'the of and stream window byte output input length distance block table code symbol match literal copy buffer memory state budget checksum header trailer member format zlib gzip deflate error result step loop load store shift mask bits index entry count offset base extra root fast slow path'.split(' ');
const text = (n) => { const parts = []; for (let size = 0; size < n;) { const word = WORDS[Math.min(r(WORDS.length), r(WORDS.length))] + r.pick([' ', ' ', ' ', ', ', '. ', '\n']); parts.push(word); size += word.length; } return Buffer.from(parts.join('')); };
const json = (n) => { const parts = []; for (let i = 0, size = 0; size < n; i++) { const line = JSON.stringify({ id: i, user: r.pick(WORDS) + r(1000), ok: r(9) > 0, ms: r(1e5) / 100, tags: [r.pick(WORDS), r.pick(WORDS)] }) + '\n'; parts.push(line); size += line.length; } return Buffer.from(parts.join('')); };
const executable = fs.readFileSync(process.execPath).subarray(8 * MiB, 24 * MiB), words = text(8 * MiB);
const inputs = {
  'machine code (Node itself)': [executable],
  'JSON lines': [json(8 * MiB)],
  'text': [words],
  'text, Huffman codes only': [words, { strategy: zlib.constants.Z_HUFFMAN_ONLY }],
  'noise': [r.bytes(8 * MiB)],
  'zeros': [Buffer.alloc(32 * MiB)],
};
console.log('MiB of output per second, zlib format, level 6 unless noted');
row(['', 'inflateSync', 'size given', 'Inflater', 'Node', 'Node, tuned']);
for (const [name, [plain, options]] of Object.entries(inputs)) {
  const data = zlib.deflateSync(plain, options);
  if (inflateOnly(data) !== plain.length) throw new Error(name);
  const times = best({
    ours: () => inflateSync(data, 'zlib'),
    sized: () => inflateSync(data, 'zlib', { expectedSize: plain.length }),
    steps: () => inflateOnly(data),
    node: () => zlib.inflateSync(data),
    tuned: () => zlib.inflateSync(data, { chunkSize: plain.length + 1 }), // one buffer of the right size
  });
  row([name, ...Object.values(times).map((ms) => (plain.length / MiB / ms * 1000).toFixed(0))]);
}

// ---- small streams -----------------------------------------------------------
const small = Array.from({ length: 20000 }, () => { const from = r.pick([executable, words]), at = r(from.length - 1100); const plain = from.subarray(at, at + 40 + r(1000)); return [zlib.deflateSync(plain), plain.length]; });
const each = (inflate) => () => { for (const [data, size] of small) inflate(data, size); };
const times = best({
  ours: each((data) => inflateSync(data, 'zlib')),
  sized: each((data, size) => inflateSync(data, 'zlib', { expectedSize: size })),
  steps: each(inflateOnly),
  node: each((data) => zlib.inflateSync(data)),
  tuned: each((data) => zlib.inflateSync(data, { chunkSize: 1041 })),
});
console.log('\nThousands of streams per second, 40 to 1,040 bytes of output each');
row(['small streams', ...Object.values(times).map((ms) => (small.length / ms).toFixed(0))]);

// ---- how long a step can take ---------------------------------------------------
// The last ones are made to be slow; no compressor writes such streams.
const fill = (bits, more) => { while (bits.length < 3 * 65536) more(bits); return bits.done(); };
const rare = Array(286).fill(0), few = Array(286).fill(0), far = Array(30).fill(0); // codes with 256 literals, one length and two distances of 15 bits
for (let i = 0; i < 256; i++) rare[i] = 15;
for (let i = 0; i < 7; i++) rare[256 + i] = i + 1;
for (let i = 0; i < 14; i++) few[i] = far[29 - i] = i + 1;
few[256] = few[257] = far[13] = far[14] = 15;
const hostile = {
  'text': zlib.deflateRawSync(words.subarray(0, MiB)),
  'machine code': zlib.deflateRawSync(executable.subarray(0, MiB)),
  'empty blocks, fixed code': fill(new Bits(), (bits) => bits.put(0, 1).put(1, 2).put(0, 7)),
  'empty blocks, full tables': fill(new Bits(), (bits) => { const [literal] = dynamicHeader(bits, 0, rare, far); bits.code(literal[256]); }),
  'literals of 15 bits': (() => { const bits = new Bits(), [literal] = dynamicHeader(bits, 0, rare, far); return fill(bits, () => bits.code(literal[r(256)])); })(),
  'matches of 15 + 15 bits': (() => {
    const bits = new Bits(), [literal, distance] = dynamicHeader(bits, 0, few, far);
    for (let i = 0; i < 1000; i++) bits.code(literal[0]);
    return fill(bits, () => bits.code(literal[257]).code(distance[13]).put(r(32), 5));
  })(),
};
console.log('\nThe longest single step with the default budget, in microseconds');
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
