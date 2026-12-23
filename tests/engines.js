// The same streams on every WebAssembly engine and compiler tier there is
// here: each result, each byte of output and in the end the whole memory have
// to be the same. A difference is a bug of an engine, or a place where the
// module depends on something that the specification leaves open.
//   node tests/engines.js [--seconds=60] [--seed=1] [--also=bun,/opt/node24/bin/node]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { random, randomCase } from './streams.js';

const option = (name, otherwise) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? otherwise;
const FORMATS = ['zlib', 'gzip', 'raw'];

/** V8: the baseline and the optimising compiler, without the trap handler, and for older processors. */
const V8 = ['', '--liftoff-only', '--no-liftoff', '--no-liftoff --no-wasm-opt', '--wasm-tiering-budget=1', '--no-liftoff --wasm-enforce-bounds-checks', '--liftoff-only --wasm-enforce-bounds-checks',
  '--no-liftoff --no-enable-avx --no-enable-bmi1 --no-enable-bmi2 --no-enable-lzcnt --no-enable-popcnt', '--liftoff-only --no-enable-avx --no-enable-bmi1 --no-enable-bmi2 --no-enable-lzcnt --no-enable-popcnt'];
/** JavaScriptCore: the interpreter alone, with one compiler or the other, and without memory protection. */
const JSC = ['', 'useBBQJIT=0 useOMGJIT=0', 'useOMGJIT=0', 'useBBQJIT=0', 'thresholdForBBQOptimizeAfterWarmUp=1 thresholdForOMGOptimizeAfterWarmUp=1', 'useWasmFastMemory=0'];

/** One line for each case on stdin: a hash of all that the module did with it. */
function digests() {
  const input = fs.readFileSync(0), { exports: wasm } = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(new URL('../lib/inflate.wasm', import.meta.url))));
  const memory = new Uint8Array(wasm.memory.buffer), words = new Uint32Array(wasm.memory.buffer), result = new Uint32Array(wasm.memory.buffer, wasm.result.value, 10);
  let hash = 0;
  const mix = (x) => { hash = Math.imul(hash ^ x, 0x01000193); hash ^= hash >>> 15; };
  wasm.begin();
  for (let at = 0; at < input.length;) {
    const size = input.readUInt32LE(at), seed = input.readUInt32LE(at + 4), format = input[at + 8], sound = input.subarray(at + 9, at + 9 + size), r = random(seed);
    at += 9 + size;
    hash = seed;
    for (let round = 0; round < 8; round++) { // the stream as it is, then with bits changed
      const data = Uint8Array.from(sound), piece = 1 + r(r.pick([70000, 3000, 20, 3])), budget = 1 + r(r.pick([70000, 70000, 500]));
      if (round && size) for (let n = 1 + r(3); n; n--) data[r(3) ? r(size) : r(Math.min(size, 60))] ^= 1 << r(8);
      wasm.skip(result[1] - result[0]);
      mix(wasm.start(format, r(4) ? Infinity : r(3000), r(2), r(2 ** 32)));
      for (let from = 0, rc = 2; rc === 2 || (rc === 1 && from < size);) {
        if (rc === 1) {
          const n = Math.min(wasm.begin(), size - from, 1 + r(piece));
          memory.set(data.subarray(from, from + n), result[1]);
          mix(wasm.commit(n));
          from += n;
        }
        mix(rc = wasm.step(1 + r(budget)));
        for (let i = 0; i < 10; i++) mix(result[i]);
        for (let i = result[2]; i < result[3]; i++) mix(memory[i]);
      }
    }
    const from = 0x8000 + r(65536), length = r(65536);
    mix(wasm.crc32(r(2 ** 32), from, length));
    mix(wasm.adler32(r(2 ** 32), from, length));
    for (const word of words) mix(word);
    process.stdout.write(`${hash >>> 0}\n`);
  }
}

function compare() {
  const seconds = Number(option('seconds', 60)), first = Number(option('seed', 1));
  if (!(seconds > 0) || !Number.isInteger(first)) throw new Error('usage: node tests/engines.js [--seconds=60] [--seed=1] [--also=runtime,runtime]');
  const settings = [process.execPath, ...option('also', '').split(',').filter(Boolean)].flatMap((runtime) => /bun[^/]*$/.test(runtime)
    ? JSC.map((s) => ({ name: `${runtime} ${s}`, runtime, flags: [], env: Object.fromEntries(s.split(' ').filter(Boolean).map((v) => `BUN_JSC_${v}`.split('='))) }))
    : V8.map((s) => ({ name: `${runtime} ${s}`, runtime, flags: s.split(' ').filter(Boolean), env: {} })));
  const end = Date.now() + seconds * 1000;
  let seed = first, streams = 0;
  do {
    const r = random(seed), cases = Array.from({ length: 200 }, () => randomCase(r)).filter(({ data }) => data.length < 50000);
    const input = Buffer.concat(cases.flatMap(({ data, format }) => { const head = Buffer.alloc(9); head.writeUInt32LE(data.length, 0); head.writeUInt32LE(r(2 ** 32), 4); head[8] = FORMATS.indexOf(format); return [head, data]; }));
    let expected;
    for (const { name, runtime, flags, env } of settings) {
      const { status, signal, stdout, stderr, error } = spawnSync(runtime, [...flags, fileURLToPath(import.meta.url), '--digests'], { input, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 2 ** 26 });
      if (error || status !== 0) throw new Error(`${name}: ${error ?? signal ?? `exit code ${status}`}\n${stderr}`);
      const got = stdout.split('\n');
      if (got.length !== cases.length + 1) throw new Error(`${name}: ${got.length - 1} answers for ${cases.length} streams`);
      const i = got.findIndex((hash, j) => hash !== (expected ??= got)[j]);
      if (i >= 0) throw new Error(`seed ${seed}, stream ${i}, ${cases[i].format}: ${name} differs from ${settings[0].name}: ${cases[i].data.toString('hex').slice(0, 2000)}`);
    }
    streams += cases.length * 8;
    seed++;
  } while (Date.now() < end);
  console.log(`seeds ${first} to ${seed - 1}: ${streams} streams, the same on ${settings.length} settings of ${new Set(settings.map((s) => s.runtime)).size} runtimes`);
}

if (process.argv.includes('--digests')) digests(); else compare();
