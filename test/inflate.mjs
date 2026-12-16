// Synthetic-corpus differential + chunking-invariance test.
// Reference 1: Python zlib (results stored in the corpus by gen_corpus.py).
// Reference 2: Node zlib (run here).
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Inflater, inflateSync, InflateError } from '../dist/index.mjs';
import { loadModule, rng, Tally, runInflate, KERNEL } from './lib.mjs';

const file = process.argv.slice(2).find(a => !a.startsWith('--')) || (process.env.CORPUS_DIR || 'corpora') + '/synth.bin';
// --sample=N: run every Nth generated case (hand-assembled and truncation cases always run)
const SAMPLE = +(process.argv.find(a => a.startsWith('--sample=')) || '--sample=1').slice(9);
const fd = fs.openSync(file, 'r');
const size = fs.fstatSync(fd).size;
const k = new Inflater(loadModule());
const T = new Tally(`inflate synthetic corpus [${KERNEL}]`);
const stats = { cases: 0, runs: 0, refOk: 0, refTrunc: 0, refErr: 0, kindDiff: [], nodeVsPython: [], bytesOut: 0, errCodes: {} };
const r = rng(777);

function nodeRef(data, raw) {
  try {
    const res = (raw ? zlib.inflateRawSync : zlib.inflateSync)(data, { info: true, maxOutputLength: 1 << 30 });
    return { st: 0, consumed: res.engine.bytesWritten, out: res.buffer };
  } catch (e) { return { st: e.code === 'Z_BUF_ERROR' ? 1 : 2 }; }
}

let pos = 0;
const hdr = Buffer.alloc(8), u32 = Buffer.alloc(4);
const rd = (n) => { const b = Buffer.allocUnsafe(n); let got = 0; while (got < n) got += fs.readSync(fd, b, got, n - got, pos + got); pos += n; return b; };
while (pos < size) {
  fs.readSync(fd, hdr, 0, 8, pos); pos += 8;
  const raw = hdr[0], refSt = hdr[1], refConsumed = hdr.readUInt32LE(2), nameLen = hdr.readUInt16LE(6);
  const name = rd(nameLen).toString();
  fs.readSync(fd, u32, 0, 4, pos); pos += 4; const cdata = rd(u32.readUInt32LE(0));
  fs.readSync(fd, u32, 0, 4, pos); pos += 4; const plain = rd(u32.readUInt32LE(0));
  stats.seen = (stats.seen || 0) + 1;
  if (SAMPLE > 1 && stats.seen % SAMPLE !== 0 && !name.startsWith('hand/') && !name.startsWith('trunc/') && !name.startsWith('multiblock/')) continue;
  stats.cases++;
  if (refSt === 0) stats.refOk++; else if (refSt === 1) stats.refTrunc++; else stats.refErr++;

  // second reference
  // (Node's gunzip continues into following members / trailing bytes, so for gzip only Python is the reference)
  const nr = raw === 2 ? { st: refSt, consumed: refConsumed, out: plain } : nodeRef(cdata, raw);
  if (nr.st !== refSt || (refSt === 0 && (nr.consumed !== refConsumed || !nr.out.equals(plain)))) stats.nodeVsPython.push(`${name}: python ${refSt} node ${nr.st}`);

  const big = plain.length > 400000, sampled = !big || (stats.cases % 8 === 0);
  const variants = [
    ['whole', {}],
    ['in1', { nextChunk: () => 1 }],
    ['rand', { nextChunk: () => 1 + r.int(300), nextBudget: () => 1 + r.int(400) }],
    ['rand2', { nextChunk: () => 1 + r.int(70000), nextBudget: () => 1 + r.int(70000) }],
  ];
  if (sampled) variants.push(['out1', { nextBudget: () => 1 }], ['in1out1', { nextChunk: () => 1, nextBudget: () => 1 }]);
  let first = null;
  for (const [vname, opt] of variants) {
    let bad = -1;
    const onOut = (mem, ptr, n, at) => { if (bad < 0 && (at + n > plain.length || plain.compare(mem, ptr, ptr + n, at, at + n) !== 0)) bad = at; };
    let res;
    try { res = runInflate(k, cdata, raw, { ...opt, onOut }); }
    catch (e) { T.ok(false, `${name} [${vname}]: threw ${e.message}`); continue; }
    stats.runs++; stats.bytesOut += res.outLen;
    const tag = `${name} [${vname}]`;
    if (refSt === 0) {
      T.ok(res.rc === 0, () => `${tag}: rc ${res.rc}, reference accepts`);
      T.ok(res.consumed === refConsumed, () => `${tag}: consumed ${res.consumed} != ${refConsumed}`);
      T.ok(bad < 0 && res.outLen === plain.length, () => `${tag}: output differs (len ${res.outLen} vs ${plain.length}, first bad piece at ${bad})`);
    } else {
      T.ok(res.rc !== 0, () => `${tag}: accepted, reference rejects`);
      T.ok(bad < 0 || refSt === 2, () => `${tag}: output before truncation point differs`);
      if ((refSt === 1) !== (res.rc === 1) && vname === 'whole') stats.kindDiff.push(`${name}: python ${refSt === 1 ? 'truncated' : 'error'}, kernel rc ${res.rc}`);
      if (res.rc < 0) stats.errCodes[res.rc] = (stats.errCodes[res.rc] || 0) + 1;
      // the hand-made repeat cases must fail with exactly 'invalid bit length repeat'
      if (/^hand\/repeat1[678]_(at_start|overflow)/.test(name)) T.ok(res.rc === -7, () => `${tag}: rc ${res.rc}, want -7`);
    }
    // chunking invariance: identical status, consumed count and output length in every variant
    if (first === null) first = res;
    else T.ok(res.rc === first.rc && res.outLen === first.outLen && (res.rc !== 0 || res.consumed === first.consumed),
              () => `${tag}: differs from whole-buffer run (rc ${res.rc}/${first.rc}, out ${res.outLen}/${first.outLen}, in ${res.consumed}/${first.consumed})`);
  }
  // output limit (bomb guard), exact size, discard mode, crc-of-input, one-shot helper
  if (refSt === 0 && sampled) {
    const stream = cdata.subarray(0, refConsumed);
    for (const [vname, opt] of [['whole', {}], ['in1out1', { nextChunk: () => 1, nextBudget: () => 1 }], ['rand', { nextChunk: () => 1 + r.int(300), nextBudget: () => 1 + r.int(400) }]]) {
      let seen = 0; const count = (m, p, n) => { seen += n; };
      let res = runInflate(k, cdata, raw, { ...opt, limit: plain.length, flags: 4 | 1 | 2, onOut: count }); stats.runs++;
      T.ok(res.rc === 0 && res.consumed === refConsumed && k.totalOut === plain.length && seen === 0 && k.crcIn === zlib.crc32(stream),
           () => `${name} [exact+discard+crc ${vname}]: rc ${res.rc} seen ${seen}`);
      res = runInflate(k, cdata, raw, { ...opt, limit: plain.length }); stats.runs++;
      T.ok(res.rc === 0, () => `${name} [limit==size ${vname}]: rc ${res.rc}`);
      res = runInflate(k, cdata, raw, { ...opt, limit: plain.length + 1 }); stats.runs++;
      T.ok(res.rc === 0, () => `${name} [limit=size+1 ${vname}]: rc ${res.rc}`);
      res = runInflate(k, cdata, raw, { ...opt, limit: plain.length + 1, flags: 4 }); stats.runs++;
      T.ok(res.rc === -16, () => `${name} [exact size+1 ${vname}]: rc ${res.rc}, want -16`);
      if (plain.length > 0) {
        for (const lim of [plain.length - 1, r.int(plain.length)]) for (const fl of [0, 4]) {
          seen = 0;
          res = runInflate(k, cdata, raw, { ...opt, limit: lim, flags: fl, onOut: count }); stats.runs++;
          T.ok(res.rc === -15 && seen <= lim, () => `${name} [limit=${lim} flags=${fl} ${vname}]: rc ${res.rc} seen ${seen}, want -15 and no excess output`);
        }
      }
    }
    if (plain.length < 4e6) {
      const o = inflateSync(k, cdata, raw);
      T.ok(o.consumed === refConsumed && plain.equals(o.output), () => `${name} [inflateSync]`);
    }
  } else if (refSt !== 0 && (stats.cases % 3) === 0) {
    let threw = false; try { inflateSync(k, cdata, raw); } catch (e) { threw = e instanceof InflateError; }
    T.ok(threw, () => `${name} [inflateSync must throw]`);
  }
}
const ok = T.report(JSON.stringify({ cases: stats.cases, runs: stats.runs, refOk: stats.refOk, refTruncated: stats.refTrunc, refError: stats.refErr,
  inflatedGiB: +(stats.bytesOut / 2 ** 30).toFixed(2), kernelErrorCodesSeen: stats.errCodes }));
console.log(`  node-zlib vs python-zlib disagreements: ${stats.nodeVsPython.length}`); for (const s of stats.nodeVsPython.slice(0, 10)) console.log('    ' + s);
console.log(`  reject-kind differences (reference "truncated" vs kernel "error" or the reverse): ${stats.kindDiff.length}`); for (const s of stats.kindDiff.slice(0, 20)) console.log('    ' + s);
process.exit(ok ? 0 : 1);
