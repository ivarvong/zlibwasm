// Fuzzer for the wasm inflater.  Every generated input is run through
//   scalar kernel: whole buffer / random chunks+budgets / (small inputs) 1-byte in + 1-byte budget
//   SIMD kernel:   whole buffer / random chunks+budgets
// and through Node's zlib.  All kernel runs must agree with each other
// exactly (status code, consumed bytes, output) and with zlib on
// accept/reject, output and consumed bytes.  Checked on every run: no wasm
// trap, budget respected, progress on every AGAIN, read-only memory intact.
// Optionally logs every case for the Python (zlib-ng) checker.
// usage: node test/fuzz.mjs [--cases=N] [--seed=S] [--log=file] [--seconds=T]
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Inflater } from '../dist/index.mjs';
import { loadModule, rng, runInflate, ROOT } from './lib.mjs';
import path from 'node:path';

const arg = (n, d) => { const a = process.argv.find(a => a.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const CASES = +arg('cases', 200000), SEED = +arg('seed', 1), LOG = arg('log', ''), SECONDS = +arg('seconds', 0);
// gzip inputs are generated only when a log is written: for gzip the Python checker is the reference
// (Node's gunzip continues into following members / trailing bytes, so it cannot serve as one).
const GZIP = LOG !== '';
const r = rng(SEED * 2654435761);
const consts = JSON.parse(fs.readFileSync(path.join(ROOT, 'build/consts.json')));
// SANITIZE=1: run the bounds-sanitized builds (every memory access checked against its region policy)
let SAN = null;
if (process.env.SANITIZE) { const { makeSanitized } = await import('./sanitizer.mjs'); SAN = { scalar: makeSanitized('inflate'), simd: makeSanitized('inflate.simd.named') }; }
const K = SAN ? { scalar: SAN.scalar.k, simd: SAN.simd.k } : { scalar: new Inflater(loadModule('inflate')), simd: new Inflater(loadModule('inflate.simd')) };

// ---- read-only memory snapshot (static tables, unused gaps, null guard) ----
const RO = [[0, consts.RES], [consts.RES + consts.RES_SIZE, consts.OFFS], [consts.ORDER, consts.LENS], [consts.CLENS + 32, consts.DYN], [consts.CLSYMTAB, consts.CLMASK], [consts.PERM, consts.IN]];
const snap = {};
for (const [n, k] of Object.entries(K)) snap[n] = RO.map(([a, b]) => Buffer.from(k.mem.subarray(a, b)));
function checkRO() {
  for (const [n, k] of Object.entries(K)) RO.forEach(([a, b], i) => {
    if (Buffer.compare(snap[n][i], k.mem.subarray(a, b)) !== 0) throw new Error(`${n}: read-only memory [0x${a.toString(16)},0x${b.toString(16)}) was modified`);
  });
}

// ---- seeds ----
const seeds = [];   // { raw, data }
{
  const text = fs.readFileSync(path.join(ROOT, 'src/20-inflate.wat'));
  const inputs = [Buffer.alloc(0), Buffer.from('a'), text.subarray(0, 200), text.subarray(1000, 3000), r.bytes(300), Buffer.alloc(3000, 0x55),
    Buffer.from('abcdefgh'.repeat(300)), Buffer.concat([r.bytes(100), text.subarray(0, 500), Buffer.alloc(600)]),
    Buffer.from(Array.from({ length: 2500 }, () => 'ACGT'[r.int(4)]).join('')),
    Buffer.from(Array.from({ length: 4000 }, () => Math.min(255, Math.floor(-Math.log(1 - r.int(1000) / 1000) * 12)))) ];
  // slices of a general-purpose corpus (Silesia), if present
  const sil = (process.env.CORPUS_DIR || 'corpora') + '/silesia-x';
  if (fs.existsSync(sil)) for (const f of fs.readdirSync(sil).sort()) {
    const fd = fs.openSync(path.join(sil, f), 'r'), size = fs.fstatSync(fd).size;
    for (let t = 0; t < 3; t++) { const b = Buffer.alloc(200 + r.int(3000)); fs.readSync(fd, b, 0, b.length, r.int(Math.max(1, size - b.length))); inputs.push(b); }
    fs.closeSync(fd);
  }
  for (const inp of inputs) for (const level of [0, 1, 4, 6, 9]) for (const strategy of [0, 1, 2, 3, 4]) for (const raw of [0, 1, 2]) {
    if (raw === 2 && (strategy !== 0 || !GZIP)) continue;
    const o = { level, strategy, memLevel: 1 + r.int(9), windowBits: 9 + r.int(7) };
    seeds.push({ raw, data: raw === 2 ? zlib.gzipSync(inp, o) : raw ? zlib.deflateRawSync(inp, o) : zlib.deflateSync(inp, o) });
  }
  if (GZIP) { // gzip members with optional header fields (FEXTRA, FNAME, FCOMMENT, FHCRC)
    for (let t = 0; t < 40; t++) {
      const plain = inputs[r.int(inputs.length)].subarray(0, r.int(500));
      let flg = r.int(32) & ~0, h = [0x1f, 0x8b, 8, flg, 1, 2, 3, 4, 0, 3];
      if (flg & 4) { const n = r.int(40); h.push(n & 255, n >> 8, ...r.bytes(n)); }
      if (flg & 8) h.push(...Buffer.from('name'.repeat(r.int(4))), 0);
      if (flg & 16) h.push(...Buffer.from('c'.repeat(r.int(9))), 0);
      if (flg & 2) { const c = zlib.crc32(Buffer.from(h)); h.push(c & 255, (c >> 8) & 255); }
      const tr = Buffer.alloc(8); tr.writeUInt32LE(zlib.crc32(plain), 0); tr.writeUInt32LE(plain.length, 4);
      seeds.push({ raw: 2, data: Buffer.concat([Buffer.from(h), zlib.deflateRawSync(plain), tr]) });
    }
  }
  // multi-block seeds
  for (let t = 0; t < 30; t++) {
    const raw = t & 1, parts = [], plain = [];
    const flushes = [zlib.constants.Z_SYNC_FLUSH, zlib.constants.Z_FULL_FLUSH];
    for (let i = 0; i < 2 + r.int(6); i++) {
      const piece = inputs[r.int(inputs.length)].subarray(0, r.int(400)); plain.push(piece);
      parts.push(zlib.deflateRawSync(piece, { level: r.int(10), finishFlush: flushes[r.int(2)] }));
    }
    parts.push(zlib.deflateRawSync(Buffer.alloc(0)));
    if (!raw) { const a = Buffer.alloc(4); a.writeUInt32BE(K.scalar.adler32(Buffer.concat(plain))); parts.unshift(Buffer.from([0x78, 0x9c])); parts.push(a); }
    seeds.push({ raw, data: Buffer.concat(parts) });
  }
  // hand-assembled edge cases from the synthetic corpus (dynamic-header special cases etc.)
  const synth = (process.env.CORPUS_DIR || 'corpora') + '/synth.bin';
  if (fs.existsSync(synth)) {
    const fd = fs.openSync(synth, 'r'), size = fs.fstatSync(fd).size, h = Buffer.alloc(8), u = Buffer.alloc(4);
    for (let pos = 0; pos < size;) {
      fs.readSync(fd, h, 0, 8, pos); pos += 8;
      const nb = Buffer.alloc(h.readUInt16LE(6)); fs.readSync(fd, nb, 0, nb.length, pos); pos += nb.length;
      fs.readSync(fd, u, 0, 4, pos); pos += 4; const clen = u.readUInt32LE(0);
      if (nb.toString().startsWith('hand/') && clen < 4000 && (h[0] !== 2 || GZIP)) { const b = Buffer.alloc(clen); fs.readSync(fd, b, 0, clen, pos); seeds.push({ raw: h[0], data: b }); }
      pos += clen; fs.readSync(fd, u, 0, 4, pos); pos += 4 + u.readUInt32LE(0);
    }
    fs.closeSync(fd);
  }
}

// ---- mutation ----
const scratch = Buffer.alloc(1 << 16);
function mutate() {
  const s = seeds[r.int(seeds.length)];
  let raw = s.raw;
  const kind = r.int(100);
  if (kind < 6) { // pure random bytes (optionally behind a valid zlib header)
    const n = r.int(200), b = r.bytes(n + 2);
    raw = r.int(GZIP ? 3 : 2); if (!raw && r.int(4)) { b[0] = 0x78; b[1] = 0x9c; }
    if (raw === 2 && r.int(4) && b.length > 4) { b[0] = 0x1f; b[1] = 0x8b; b[2] = 8; b[3] &= 0x1f; }
    return { raw, data: b };
  }
  let d = Buffer.from(s.data);
  if (kind < 9 && d.length > 2 && raw !== 2) { raw = 1 - raw; if (raw) d = d.subarray(2); else d = Buffer.concat([Buffer.from([0x78, 0x9c]), d]); } // re-wrap
  else if (kind < 10 && GZIP) raw = r.int(3);                                             // wrong format
  const nmut = kind < 12 ? 0 : 1 + (r.int(8) === 0 ? r.int(6) : 0);
  for (let m = 0; m < nmut && d.length > 0; m++) {
    // bias positions toward the start (block headers / code tables)
    const pos = () => r.int(3) === 0 ? r.int(Math.min(d.length, 48)) : r.int(d.length);
    switch (r.int(9)) {
      case 0: case 1: case 2: d[pos()] ^= 1 << r.int(8); break;                    // bit flip
      case 3: d[pos()] = r() & 255; break;                                            // random byte
      case 4: d = d.subarray(0, r.int(d.length + 1)); break;                          // truncate
      case 5: { const p = pos(), ins = r.bytes(1 + r.int(4)); d = Buffer.concat([d.subarray(0, p), ins, d.subarray(p)]); break; }  // insert
      case 6: { const p = pos(), n = 1 + r.int(4); d = Buffer.concat([d.subarray(0, p), d.subarray(Math.min(d.length, p + n))]); break; } // delete
      case 7: { const o = seeds[r.int(seeds.length)].data; const p = pos(); d = Buffer.concat([d.subarray(0, p), o.subarray(r.int(o.length + 1))]); break; } // splice
      case 8: { const p = pos(); d[p] = [0, 0xff, 0x80, 0x7f, 0x01][r.int(5)]; break; }  // interesting byte
    }
  }
  if (r.int(3) === 0) d = Buffer.concat([d, r.bytes(1 + r.int(12))]);                 // trailing garbage
  if (d.length > 6000) d = d.subarray(0, 6000);
  return { raw, data: d };
}

function nodeRef(data, raw) {
  try {
    const res = (raw ? zlib.inflateRawSync : zlib.inflateSync)(data, { info: true, maxOutputLength: 64 << 20 });
    return { st: 0, consumed: res.engine.bytesWritten, out: res.buffer };
  } catch (e) { return { st: e.code === 'Z_BUF_ERROR' ? 1 : 2, code: e.code }; }
}

// ---- main loop ----
let out0 = Buffer.alloc(1 << 20), fails = 0;
const stats = { cases: 0, executions: 0, accepted: 0, truncated: 0, rejected: 0, kindDiff: 0, kindDiffBy: {}, gzipCases: 0, maxOut: 0, err: {} };
const failures = [];
const fail = (c, msg) => { fails++; if (failures.length < 10) failures.push(`${msg} :: raw=${c.raw} input=${c.data.toString('hex').slice(0, 400)}`); };
let logFd = LOG ? fs.openSync(LOG, 'w') : 0, logBuf = [], logBytes = 0;
const t0 = Date.now();
for (let i = 0; (SECONDS ? Date.now() - t0 < SECONDS * 1000 : i < CASES); i++) {
  const c = mutate();
  stats.cases++;
  let first = null, olen0 = 0;
  const variants = [
    ['scalar/whole', K.scalar, {}],
    ['simd/whole', K.simd, {}],
    ['scalar/rand', K.scalar, { nextChunk: () => 1 + r.int(40), nextBudget: () => 1 + r.int(300) }],
    ['simd/rand', K.simd, { nextChunk: () => 1 + r.int(600), nextBudget: () => 1 + r.int(2000) }],
  ];
  if (c.data.length <= 600) variants.push([i & 1 ? 'simd/in1out1' : 'scalar/in1out1', i & 1 ? K.simd : K.scalar, { nextChunk: () => 1, nextBudget: () => 1 }]);
  for (const [vn, k, opt] of variants) {
    let res, bad = false, n0 = 0;
    const onOut = first === null
      ? (mem, ptr, n, at) => { if (at + n > out0.length) { const nb = Buffer.alloc(Math.max(out0.length * 2, at + n)); out0.copy(nb, 0, 0, at); out0 = nb; } out0.set(mem.subarray(ptr, ptr + n), at); }
      : (mem, ptr, n, at) => { if (at + n > olen0 || out0.compare(mem, ptr, ptr + n, at, at + n) !== 0) bad = true; };
    try { res = runInflate(k, c.data, c.raw, { ...opt, onOut, maxCalls: 80e6 }); }
    catch (e) { fail(c, `${vn}: threw ${e.constructor.name}: ${e.message}`); continue; }
    stats.executions++;
    if (first === null) { first = res; olen0 = res.outLen; }
    else if (res.rc !== first.rc || res.outLen !== olen0 || bad || (res.rc === 0 && res.consumed !== first.consumed))
      fail(c, `${vn} differs from scalar/whole: rc ${res.rc}/${first.rc} out ${res.outLen}/${olen0} consumed ${res.consumed}/${first.consumed} badbytes ${bad}`);
  }
  if (first === null) continue;
  if (olen0 > stats.maxOut) stats.maxOut = olen0;
  const ref = c.raw === 2 ? null : nodeRef(c.data, c.raw);
  if (ref === null) stats.gzipCases++;
  else if (ref.st === 0) {
    stats.accepted++;
    if (first.rc !== 0) fail(c, `zlib accepts, kernel rc ${first.rc}`);
    else if (first.consumed !== ref.consumed || olen0 !== ref.out.length || ref.out.compare(out0, 0, olen0) !== 0) fail(c, `output/consumed differs from zlib (${first.consumed} vs ${ref.consumed}, ${olen0} vs ${ref.out.length})`);
    else if (i % 4 === 0) { // exact expected size must still succeed; one less must be the bomb guard
      const k = i & 4 ? K.simd : K.scalar;
      let a = runInflate(k, c.data, c.raw, { limit: olen0, flags: 4 }); stats.executions++;
      if (a.rc !== 0) fail(c, `expect=exact gives rc ${a.rc}`);
      if (olen0 > 0) { let seen = 0; a = runInflate(k, c.data, c.raw, { limit: olen0 - 1, onOut: (m, p, n) => { seen += n; } }); stats.executions++; if (a.rc !== -15 || seen > olen0 - 1) fail(c, `expect-1 gives rc ${a.rc}, ${seen} bytes out`); }
    }
  } else {
    if (ref.st === 1) stats.truncated++; else stats.rejected++;
    if (first.rc === 0) fail(c, `zlib rejects (${ref.code}), kernel accepts`);
    else if ((ref.st === 1) !== (first.rc === 1)) { stats.kindDiff++; const key = `zlib:${ref.st === 1 ? 'truncated' : ref.code}/kernel:${first.rc}`; stats.kindDiffBy[key] = (stats.kindDiffBy[key] || 0) + 1; }
    if (first.rc < 0) stats.err[first.rc] = (stats.err[first.rc] || 0) + 1;
  }
  if (logFd) { // record for the Python checker: raw, rc, consumed, outlen, adler(out), input
    const h = Buffer.alloc(18);
    h[0] = c.raw; h.writeInt8(first.rc, 1); h.writeUInt32LE(first.consumed, 2); h.writeUInt32LE(olen0, 6);
    h.writeUInt32LE(K.scalar.adler32(out0.subarray(0, olen0)), 10); h.writeUInt32LE(c.data.length, 14);
    logBuf.push(h, c.data); logBytes += 18 + c.data.length;
    if (logBytes > 8 << 20) { fs.writeSync(logFd, Buffer.concat(logBuf)); logBuf = []; logBytes = 0; }
  }
  if ((i & 1023) === 0) checkRO();
}
checkRO();
if (logFd) { fs.writeSync(logFd, Buffer.concat(logBuf)); fs.closeSync(logFd); }
if (SAN) console.log(`  sanitizer: ${SAN.scalar.st.sites} instrumented access sites per module; ${SAN.scalar.st.checks + SAN.simd.st.checks} memory accesses checked, ${SAN.scalar.st.violations + SAN.simd.st.violations} violations`);
console.log(`${fails ? 'FAIL' : 'PASS'} fuzz inflate${SAN ? ' (sanitized)' : ''} seed=${SEED}: ${JSON.stringify({ ...stats, seeds: seeds.length, failures: fails, seconds: +((Date.now() - t0) / 1000).toFixed(1) })}`);
for (const f of failures) console.log('   ' + f);
process.exit(fails ? 1 : 0);
