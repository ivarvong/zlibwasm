// Build: concatenate src/*.wat, apply the textual switches, substitute named
// constants, assemble with wabt (wat2wasm) keeping the name section.
//   ;;@const NAME expr   named constant; %NAME% in code is replaced by its value
//   ;;@I  instrumented build only     ;;@S  SIMD build only
//   ;;@N  scalar build only
//   *.simd.wat / *.scalar.wat         whole file for one variant only
// Then the SIMD variant is passed through binaryen's wasm-opt -Oz: that binary is the product.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import wabtInit from 'wabt';
import binaryen from 'binaryen';
const root = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(root, 'src'), outDir = path.join(root, 'build');

// `replace` maps a source file name to another path (bench/ablation.mjs builds historical variants with it)
export function preprocess({ simd = false, instr = false, overrides = {}, replace = {} } = {}) {
  let files = fs.readdirSync(srcDir).filter(f => f.endsWith('.wat')).map(f => path.join(srcDir, f));
  files = files.filter(f => !f.endsWith(simd ? '.scalar.wat' : '.simd.wat'))
    .sort((a, b) => path.basename(a) < path.basename(b) ? -1 : 1);
  let text = files.map(f => fs.readFileSync(replace[path.basename(f)] || f, 'utf8')).join('\n');
  const on = (tag, enabled) => { if (enabled) text = text.replace(new RegExp(`^;;@${tag} ?`, 'gm'), ''); };
  on('I', instr); on('S', simd); on('N', !simd);
  const consts = {};
  for (const m of text.matchAll(/^\s*;;@const\s+(\w+)\s+(.+)$/gm)) {
    const names = Object.keys(consts);
    const v = (m[1] in overrides) ? overrides[m[1]]
      : Number(new Function(...names, `return (${m[2]});`)(...names.map(n => consts[n])));
    if (!Number.isInteger(v)) throw new Error(`const ${m[1]} is not an integer`);
    consts[m[1]] = v;
  }
  const val = (n) => { if (!(n in consts)) throw new Error('unknown const ' + n); return consts[n]; };
  // sums like %A%+%B% inside a const operand are folded here
  text = text.replace(/\((i32|i64)\.const\s+([^()]*%[^()]*)\)/g, (_, ty, expr) =>
    `(${ty}.const ${new Function(`return (${expr.replace(/%(\w+)%/g, (_, n) => `(${val(n)})`)});`)()})`);
  text = text.replace(/%(\w+)%/g, (_, n) => String(val(n)));
  return { text, consts };
}

let wabtP;
const FEATURES = () => binaryen.Features.BulkMemory | (binaryen.Features.BulkMemoryOpt || 0) | binaryen.Features.SIMD128 |
  binaryen.Features.NontrappingFPToInt | binaryen.Features.SignExt | binaryen.Features.MutableGlobals;

/** Assemble one variant with wabt (name section kept). */
export async function build(name, opts) {
  const wabt = await (wabtP ??= wabtInit());
  const { text, consts } = preprocess(opts);
  const out = path.join(outDir, name);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out + '.wat', text);
  const mod = wabt.parseWat(name + '.wat', text, { bulk_memory: true, sat_float_to_int: true, sign_extension: true, simd: true });
  mod.validate();
  const { buffer } = mod.toBinary({ write_debug_names: true });
  fs.writeFileSync(out + '.wasm', buffer);
  mod.destroy();
  return { consts, size: buffer.length, buffer };
}

/** binaryen `wasm-opt -Oz` (optimize level 2, shrink level 2). */
export function optimizeOz(bin, keepNames) {
  const m = binaryen.readBinary(bin); m.setFeatures(FEATURES());
  binaryen.setOptimizeLevel(2); binaryen.setShrinkLevel(2); binaryen.setDebugInfo(keepNames);
  m.optimize();
  if (!m.validate()) throw new Error('optimized module does not validate');
  const out = m.emitBinary(); m.dispose();
  return out;
}
/** Drop all custom sections (the name section). */
export function stripCustom(bin) {
  const parts = [bin.subarray(0, 8)];
  for (let p = 8; p < bin.length;) {
    const id = bin[p]; let q = p + 1, len = 0, sh = 0, b;
    do { b = bin[q++]; len |= (b & 127) << sh; sh += 7; } while (b & 128);
    if (id !== 0) parts.push(bin.subarray(p, q + len));
    p = q + len;
  }
  return Buffer.concat(parts);
}

// Outputs (build/):
//   inflate.simd.wasm        THE PRODUCT: SIMD sources, wasm-opt -Oz, no name section
//   inflate.simd.named.wasm  the same optimized code with its name section (bounds sanitizer, profiling);
//                            the build fails unless stripping its names gives the product byte for byte
//   inflate.wasm             test oracle: scalar sources exactly as assembled (not optimized, named)
//   unopt/inflate.simd.wasm  SIMD sources exactly as assembled (reference for size / speed comparisons)
//   inflate.instr.wasm, inflate.simd.instr.wasm   counters compiled in (not optimized)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sizes = {};
  const scalar = await build('inflate', {}); sizes['inflate.wasm (scalar oracle, as assembled)'] = scalar.size;
  fs.writeFileSync(path.join(outDir, 'consts.json'), JSON.stringify(scalar.consts, null, 1));
  const simd = await build('unopt/inflate.simd', { simd: true }); sizes['unopt/inflate.simd.wasm (as assembled)'] = simd.size;
  const product = optimizeOz(simd.buffer, false), named = optimizeOz(simd.buffer, true);
  if (Buffer.compare(Buffer.from(product), stripCustom(Buffer.from(named))) !== 0) throw new Error('named and stripped -Oz builds differ in code');
  fs.writeFileSync(path.join(outDir, 'inflate.simd.wasm'), product); sizes['inflate.simd.wasm (PRODUCT: -Oz, no names)'] = product.length;
  fs.writeFileSync(path.join(outDir, 'inflate.simd.named.wasm'), named); sizes['inflate.simd.named.wasm'] = named.length;
  sizes['scalar after -Oz (not shipped)'] = optimizeOz(scalar.buffer, false).length;
  for (const [name, opts] of [['inflate.instr', { instr: true }], ['inflate.simd.instr', { simd: true, instr: true }]]) sizes[name + '.wasm'] = (await build(name, opts)).size;
  fs.writeFileSync(path.join(outDir, 'sizes.json'), JSON.stringify(sizes, null, 1));
  console.log(JSON.stringify(sizes));
}
