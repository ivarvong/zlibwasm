// Step-3 experiment (not adopted): rebuilds the SIMD module from the archived experimental sources in
// bench/experiments/ with each optimisation switch on its own, as assembled and after -Oz, into build/exp/.
// Measure with:  node ../git/bench/ab.mjs 25 base=build/exp/s3-base.oz.wasm reuse-cl=build/exp/s3-reuse-cl.oz.wasm ...
import fs from 'node:fs'; import path from 'node:path';
import { build, optimizeOz } from '../build.mjs';
import { ROOT } from '../test/lib.mjs';
const replace = { '20-inflate.wat': path.join(ROOT, 'bench/experiments/20-inflate.lazy-reuse-vdouble.wat'), '00-head.wat': path.join(ROOT, 'bench/experiments/00-head.lazy-reuse-vdouble.wat') };
const V = { base: { REUSE_CL: 0, LAZY_DIST: 0, VDOUBLE: 0 }, 'reuse-cl': { REUSE_CL: 1, LAZY_DIST: 0, VDOUBLE: 0 }, 'lazy-dist': { REUSE_CL: 0, LAZY_DIST: 1, VDOUBLE: 0 },
            vdouble: { REUSE_CL: 0, LAZY_DIST: 0, VDOUBLE: 1 }, all: { REUSE_CL: 1, LAZY_DIST: 1, VDOUBLE: 1 } };
for (const [name, overrides] of Object.entries(V)) {
  const r = await build(`exp/s3-${name}`, { simd: true, overrides, replace });
  const oz = optimizeOz(r.buffer, false); fs.writeFileSync(path.join(ROOT, 'build/exp', `s3-${name}.oz.wasm`), oz);
  console.log(name, r.size, 'bytes as assembled,', oz.length, 'after -Oz');
}
