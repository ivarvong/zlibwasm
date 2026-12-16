// Run large / structured streams through the bounds-sanitized builds
// (window slides, stored blocks, max-distance matches, long runs, all
// chunkings), and prove the sanitizer itself detects an out-of-policy access.
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { makeSanitized } from './sanitizer.mjs';
import { rng, runInflate, Tally, ROOT } from './lib.mjs';
const r = rng(4242), T = new Tally('sanitized corpus');
const text = Buffer.concat(fs.readdirSync(path.join(ROOT, 'src')).filter(f => f.endsWith('.wat')).map(f => fs.readFileSync(path.join(ROOT, 'src', f))));
const blk = r.bytes(32768);
const inputs = [Buffer.alloc(0), Buffer.from('x'), text, Buffer.concat([text, text, text, text]).subarray(0, 400000), Buffer.alloc(300000), r.bytes(150000),
  Buffer.concat([blk, blk, blk.subarray(0, 999), blk]), Buffer.from('abc'.repeat(70000)), Buffer.from(Array.from({ length: 200000 }, () => 'ACGT'[r.int(4)]).join(''))];
let checks = 0, runs = 0;
for (const name of ['inflate', 'inflate.simd.named']) {
  const { k, st } = makeSanitized(name);
  for (const inp of inputs) for (const level of [0, 1, 6, 9]) for (const raw of [0, 1, 2]) {
    const z = Buffer.concat([raw === 2 ? zlib.gzipSync(inp, { level }) : raw ? zlib.deflateRawSync(inp, { level }) : zlib.deflateSync(inp, { level }), r.bytes(9)]);
    for (const opt of [{}, { nextChunk: () => 1 + r.int(5000), nextBudget: () => 1 + r.int(9000) }, { nextChunk: () => 1 + r.int(9), nextBudget: () => 1 + r.int(9) }]) {
      let bad = false;
      let res; try { res = runInflate(k, z, raw, { ...opt, onOut: (m, p, n, at) => { if (inp.compare(m, p, p + n, at, at + n) !== 0) bad = true; } }); } catch (e) { T.ok(false, `${name}: ${e.message}`); continue; }
      runs++;
      T.ok(res.rc === 0 && !bad && res.outLen === inp.length && res.consumed === z.length - 9, `${name} L${level} raw${raw} len${inp.length}: rc ${res.rc}`);
    }
  }
  // crc-of-input flag and exported checksums under the sanitizer
  const z = zlib.deflateSync(text); k.run(z, 0, { crcInput: true }); T.ok(k.crcIn === zlib.crc32(z), 'crc of input');
  T.ok(k.adler32(text) === (k.run(z, 0), k.check), 'adler32 export');
  T.ok(k.crc32(text) === zlib.crc32(text), 'crc32 export');
  checks += st.checks; T.ok(st.violations === 0, 'violations');
}
// negative control: with WB removed from $inflate's write policy the very first literal must be flagged
{
  const { k, st } = makeSanitized('inflate', { breakPolicy: true });
  let caught = false; try { k.run(zlib.deflateSync(Buffer.from('hello'))); } catch (e) { caught = /sanitizer/.test(e.message); }
  T.ok(caught && st.violations === 1, 'negative control: sanitizer did not flag a forbidden write');
}
const ok = T.report(JSON.stringify({ runs, memoryAccessesChecked: checks }));
process.exit(ok ? 0 : 1);
