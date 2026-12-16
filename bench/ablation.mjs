// Before/after table for each optimisation step, measured in one session.
// Builds historical variants (bench/history/*.wat are snapshots of
// src/20-inflate.wat before each step) into build/exp/ and times
//   (a) long stream: silesia/samba + dickens, zlib -6, discard   (MiB/s out)
//   (b) 20,000 small zlib streams back to back, discard           (MiB/s in)
// Also: chained literals off, instrumented, and wasm-opt -Oz (the shipped product).
import fs from 'node:fs'; import path from 'node:path'; import zlib from 'node:zlib';
import { build, optimizeOz } from '../build.mjs';
import { Inflater, Format, F_DISCARD } from '../dist/index.mjs';
import { rng, ROOT } from '../test/lib.mjs';
const H = (f) => ({ '20-inflate.wat': path.join(ROOT, 'bench/history', f) });
const variants = [
  ['step 0: baseline (byte-wise bit pulls, full 2^10/2^8 tables, no literal chaining)', { replace: H('20-inflate.step0-api.wat'), overrides: { CHAIN_MIN: 64 } }],
  ['step 0 + chained literals', { replace: H('20-inflate.step0-api.wat') }],
  ['step 1: + adaptive-root doubling table build', { replace: H('20-inflate.step1-build.wat') }],
  ['step 2: + 8-byte refill in every state, inner code-length loops', { replace: H('20-inflate.step2-refill.wat') }],
  ['final: + zero-run skipping in table build', {}],
  ['final, chained literals off', { overrides: { CHAIN_MIN: 64 } }],
  ['final, instrumented (counters compiled in)', { instr: true }],
];
const sil = (process.env.CORPUS_DIR || 'corpora') + '/silesia-x', r = rng(5);
const samba = fs.readFileSync(path.join(sil, 'samba')), plain = Buffer.concat([samba, fs.readFileSync(path.join(sil, 'dickens'))]), z = zlib.deflateSync(plain);
const parts = []; for (let i = 0; i < 20000; i++) { const n = 40 + r.int(1000), o = r.int(samba.length - n); parts.push(zlib.deflateSync(samba.subarray(o, o + n))); }
const cat = Buffer.concat(parts);
const now = () => Number(process.hrtime.bigint()) / 1e6;
const best = (fn, reps = 11) => { fn(); fn(); let b = 1e9; for (let i = 0; i < reps; i++) { const t = now(); fn(); b = Math.min(b, now() - t); } return b; };
function measure(bin) {
  const k = new Inflater(new WebAssembly.Module(bin));
  const a = best(() => { if (k.run(z, Format.ZLIB, { discard: true }) !== 0) throw new Error('run'); });
  const b = best(() => {
    k.reset(); let pos = k.push(cat, 0), n = 0;
    for (;;) {
      let rc = k.startWith(Format.ZLIB, F_DISCARD, -1, 0, 1 << 18);
      while (rc !== 0) { if (rc === 1) { if (pos >= cat.length) break; pos += k.push(cat, pos); } else if (rc < 0) throw new Error('rc ' + rc); rc = k.step(1 << 18); }
      if (rc !== 0) break; n++;
      if (k.inAvail === 0) { if (pos >= cat.length) break; pos += k.push(cat, pos); }
    }
    if (n !== parts.length) throw new Error('count');
  });
  return [(plain.length / 1048576 / a * 1000).toFixed(0), (cat.length / 1048576 / b * 1000).toFixed(1)];
}
const rows = [];
let i = 0;
for (const [label, opts] of variants) {
  const row = { variant: label };
  for (const simd of [false, true]) {
    const name = `exp/v${i}.${simd ? 'simd' : 'scalar'}`;
    await build(name, { ...opts, simd });
    const bin = fs.readFileSync(path.join(ROOT, 'build', name + '.wasm'));
    const [a, b] = measure(bin);
    row[`${simd ? 'SIMD' : 'scalar'} long MiB/s`] = +a; row[`${simd ? 'SIMD' : 'scalar'} small MiB/s`] = +b;
  }
  rows.push(row); console.log(JSON.stringify(row)); i++;
}
{ // wasm-opt -Oz: the SIMD result is the shipped product (build/inflate.simd.wasm)
  const row = { variant: 'final, after wasm-opt -Oz (SIMD column = the shipped product)' };
  for (const simd of [false, true]) {
    const bin = optimizeOz(fs.readFileSync(path.join(ROOT, 'build', simd ? 'unopt/inflate.simd.wasm' : 'inflate.wasm')), false);
    if (simd && Buffer.compare(Buffer.from(bin), fs.readFileSync(path.join(ROOT, 'build/inflate.simd.wasm'))) !== 0) throw new Error('product mismatch');
    const [a, b] = measure(bin);
    row[`${simd ? 'SIMD' : 'scalar'} long MiB/s`] = +a; row[`${simd ? 'SIMD' : 'scalar'} small MiB/s`] = +b; row[`${simd ? 'SIMD' : 'scalar'} bytes`] = bin.length;
  }
  rows.push(row); console.log(JSON.stringify(row));
}
fs.writeFileSync(path.join(ROOT, 'bench/ablation.json'), JSON.stringify(rows, null, 1));
