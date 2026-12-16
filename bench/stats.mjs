// Instrumented build: run workloads and print the counters; also JS heap
// growth over a long run (use --expose-gc), instantiation cost and memory.
// usage: node --expose-gc bench/stats.mjs
import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib';
import { Inflater, Format, F_DISCARD, Status } from '../dist/index.mjs';
import { loadModule, rng } from '../test/lib.mjs';
const NAMES = ['bytes in', 'bytes out', 'stored blocks', 'fixed blocks', 'dynamic blocks', 'table builds', 'fast-loop symbols', 'fast-loop root-table misses',
  'careful-path symbols', 'careful-path root-table misses', 'step calls', 'max work in one step (in+out bytes)', 'high-water wp-WB', 'high-water input region', 'window slides'];
const sil = (process.env.CORPUS_DIR || 'corpora') + '/silesia-x', r = rng(5);
const samba = fs.readFileSync(path.join(sil, 'samba'));
const out = {};
for (const variant of ['inflate.instr', 'inflate.simd.instr']) {
  const k = new Inflater(loadModule(variant));
  const jobs = {
    'silesia/samba zlib -6, budget 64 KiB': () => k.run(zlib.deflateSync(samba), Format.ZLIB, { discard: true }),
    'silesia/samba zlib -6, budget 1 KiB': () => k.run(zlib.deflateSync(samba), Format.ZLIB, { discard: true, budget: 1024 }),
    'silesia/x-ray zlib -9 (long codes)': () => k.run(zlib.deflateSync(fs.readFileSync(path.join(sil, 'x-ray')), { level: 9 }), Format.ZLIB, { discard: true }),
    'random 8 MiB (stored)': () => k.run(zlib.deflateSync(r.bytes(8 << 20)), Format.ZLIB, { discard: true }),
    '5,000 small streams (40..1040 B)': () => { for (let i = 0; i < 5000; i++) { const n = 40 + r.int(1000), o = r.int(samba.length - n); if (k.run(zlib.deflateSync(samba.subarray(o, o + n)), Format.ZLIB, { discard: true }) !== 0) throw new Error('rc'); } return 0; },
  };
  for (const [name, job] of Object.entries(jobs)) {
    k.x.stat_reset(); if (job() !== 0) throw new Error('job failed');
    const st = {}; NAMES.forEach((n, i) => { st[n] = k.x.stat(i); });
    out[`${variant}: ${name}`] = st;
  }
}
console.log(JSON.stringify(out, null, 1));

// ---- JS-side steady-state allocation: long run through the step API ----
{
  const k = new Inflater(loadModule('inflate.simd')), z = zlib.deflateSync(samba);
  const sinkBuf = new Uint8Array(131072); let total = 0;
  const once = () => {
    k.reset(); k.init(Format.ZLIB); let pos = 0;
    for (;;) {
      const rc = k.step(65536); const n = k.outLen;
      if (n) { sinkBuf.set(k.mem.subarray(k.outPtr, k.outPtr + n)); total += n; }       // subarray: one short-lived view per piece
      if (rc === Status.AGAIN) continue;
      if (rc !== Status.NEED_INPUT) { if (rc !== 0) throw new Error('rc'); break; }
      pos += k.push(z, pos);
    }
  };
  const onceNoView = () => {                                                              // strictly allocation-free variant
    k.reset(); k.init(Format.ZLIB, { discard: true }); let pos = 0;
    for (;;) { const rc = k.step(65536); total += k.outLen; if (rc === Status.AGAIN) continue; if (rc !== Status.NEED_INPUT) break; pos += k.push(z, pos, Math.min(z.length, pos + k.inputCapacity)); }
  };
  for (const [name, fn, iters] of [['stream-out with per-piece subarray view', once, 500], ['discard, no views', onceNoView, 500]]) {
    for (let i = 0; i < 20; i++) fn(); globalThis.gc?.();
    const h0 = process.memoryUsage().heapUsed; total = 0; const t0 = Date.now();
    for (let i = 0; i < iters; i++) fn();
    const h1 = process.memoryUsage().heapUsed; globalThis.gc?.(); const h2 = process.memoryUsage().heapUsed;
    console.log(`heap [${name}]: ${(iters * samba.length / 2 ** 30).toFixed(1)} GiB inflated in ${((Date.now() - t0) / 1000).toFixed(1)} s; heapUsed before ${h0}, after ${h1} (delta ${h1 - h0}), after gc ${h2} (delta ${h2 - h0})`);
  }
}
// ---- instantiation cost and memory per instance ----
{
  const mod = loadModule('inflate.simd'); globalThis.gc?.();
  const m0 = process.memoryUsage(), t0 = process.hrtime.bigint(), keep = [];
  for (let i = 0; i < 500; i++) keep.push(new Inflater(mod));
  const dt = Number(process.hrtime.bigint() - t0) / 1e6; globalThis.gc?.(); const m1 = process.memoryUsage();
  console.log(`instantiate: ${(dt / 500 * 1000).toFixed(0)} us per instance (incl. start function: CRC and Huffman static tables); 500 instances: arrayBuffers +${((m1.arrayBuffers - m0.arrayBuffers) / 500).toFixed(0)} B, heapUsed +${((m1.heapUsed - m0.heapUsed) / 500).toFixed(0)} B, rss +${((m1.rss - m0.rss) / 500).toFixed(0)} B per instance; wasm memory ${keep[0].memoryBytes} B each`);
}
