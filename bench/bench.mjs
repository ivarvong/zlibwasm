// Throughput benchmark of the library (MiB/s of inflated output, best of N).
// usage: node bench/bench.mjs [--quick] [--json=out.json]
// Corpora: Silesia (via a GitHub mirror, corpora/silesia-x) + synthetic.
// Compared, on identical compressed streams:
//   wasm scalar / SIMD, "stream-out" (every output piece copied into a JS
//     buffer) and "discard" (verify + find the end, no output handed out)
//   Node's native zlib: one inflateSync call over the whole stream (call
//     overhead amortised over megabytes) and the streaming API (64 KiB writes)
//   pako (pure JS): one call and streaming (64 KiB pushes)
import fs from 'node:fs'; import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { Inflater, Format, F_DISCARD } from '../dist/index.mjs';
import { loadModule, rng } from '../test/lib.mjs';
const pako = createRequire(import.meta.url)('pako');
const QUICK = process.argv.includes('--quick');
const jsonArg = process.argv.find(a => a.startsWith('--json='));
const REPS = QUICK ? 2 : 5;
const K = { scalar: new Inflater(loadModule('inflate')), simd: new Inflater(loadModule('inflate.simd')) };
const MiB = 1048576, now = () => Number(process.hrtime.bigint()) / 1e6;
function best(fn) { fn(); let b = Infinity; for (let i = 0; i < REPS; i++) { const t = now(); fn(); b = Math.min(b, now() - t); } return b; }
async function bestAsync(fn) { await fn(); let b = Infinity; for (let i = 0; i < REPS; i++) { const t = now(); await fn(); b = Math.min(b, now() - t); } return b; }
const r = rng(99), outBuf = Buffer.alloc(131072);   // an output piece is at most 98,304 bytes
const copySink = (m, p, n) => { outBuf.set(m.subarray(p, p + n), 0); };
const results = { node: process.version, zlib: process.versions.zlib, v8: process.versions.v8, reps: REPS, streams: [], small: null, checksums: null };

async function row(name, plain, z, format) {
  const res = { name, 'plain MiB': +(plain.length / MiB).toFixed(1), ratio: +(plain.length / z.length).toFixed(2) };
  const mbps = (ms) => +(plain.length / MiB / (ms / 1000)).toFixed(0);
  for (const [kn, k] of Object.entries(K)) {
    let n = 0; if (k.run(z, format, { sink: (m, p, len) => { n += len; } }) !== 0 || n !== plain.length || k.totalIn !== z.length) throw new Error('bench: bad inflate ' + name);
    res[`wasm ${kn} stream-out`] = mbps(best(() => k.run(z, format, { sink: copySink })));
    res[`wasm ${kn} discard`] = mbps(best(() => k.run(z, format, { discard: true })));
  }
  const [one, mk] = format === Format.GZIP ? [zlib.gunzipSync, zlib.createGunzip] : format === Format.RAW ? [zlib.inflateRawSync, zlib.createInflateRaw] : [zlib.inflateSync, zlib.createInflate];
  res['node zlib 1 call'] = mbps(best(() => one(z)));
  res['node zlib streaming'] = mbps(await bestAsync(() => new Promise((ok, rej) => {
    const inf = mk({ chunkSize: 65536 }); let n = 0;
    inf.on('data', (c) => { n += c.length; }); inf.on('end', () => n === plain.length ? ok() : rej(new Error('len'))); inf.on('error', rej);
    let pos = 0; const pump = () => { while (pos < z.length) { const c = z.subarray(pos, pos + 65536); pos += c.length; if (!inf.write(c)) { inf.once('drain', pump); return; } } inf.end(); }; pump();
  })));
  const pk = format === Format.RAW ? { raw: true } : {};
  res['pako 1 call'] = mbps(best(() => { if (pako.inflate(z, pk).length !== plain.length) throw new Error('pako'); }));
  res['pako streaming'] = mbps(best(() => { const inf = new pako.Inflate({ chunkSize: 65536, ...pk }); inf.onData = () => {}; for (let pos = 0; pos < z.length; pos += 65536) inf.push(z.subarray(pos, pos + 65536), false); inf.push(new Uint8Array(0), true); if (inf.err) throw new Error('pako'); }));
  results.streams.push(res); console.log(JSON.stringify(res));
}

const sil = (process.env.CORPUS_DIR || 'corpora') + '/silesia-x';
const files = fs.existsSync(sil) ? fs.readdirSync(sil).sort() : [];
const all = [];
for (const f of files) {
  const plain = fs.readFileSync(path.join(sil, f)); all.push(plain);
  if (!QUICK || ['dickens', 'samba', 'x-ray'].includes(f)) await row(`silesia/${f} zlib -6`, plain, zlib.deflateSync(plain, { level: 6 }), Format.ZLIB);
}
if (all.length && !QUICK) {
  const total = Buffer.concat(all);
  for (const level of [1, 6, 9]) await row(`silesia (all 12 files) zlib -${level}`, total, zlib.deflateSync(total, { level }), Format.ZLIB);
  await row('silesia (all 12 files) gzip -6', total, zlib.gzipSync(total, { level: 6 }), Format.GZIP);
  await row('silesia (all 12 files) raw deflate -6', total, zlib.deflateRawSync(total, { level: 6 }), Format.RAW);
}
const SZ = QUICK ? 8 * MiB : 64 * MiB;
const synth = [
  ['synthetic: zeros (length-258 runs, distance 1)', Buffer.alloc(SZ), { level: 6 }],
  ['synthetic: random bytes (stored blocks)', r.bytes(SZ / 4), { level: 6 }],
  ['synthetic: ACGT (literals, 2-bit codes)', Buffer.from(Array.from({ length: SZ / 4 }, () => 65 + [0, 2, 6, 19][r.int(4)])), { level: 6 }],
  ['synthetic: period-3 pattern (short-distance matches)', Buffer.from('abc'.repeat(SZ / 12)), { level: 6 }],
  ['synthetic: period-13 pattern', Buffer.from('abcdefghijklm'.repeat(SZ / 52)), { level: 6 }],
];
if (all.length) synth.push(['silesia/samba huffman-only', all[files.indexOf('samba')], { level: 6, strategy: zlib.constants.Z_HUFFMAN_ONLY }], ['silesia/samba fixed codes', all[files.indexOf('samba')], { level: 6, strategy: zlib.constants.Z_FIXED }]);
for (const [name, plain, opt] of synth) await row(name, plain, zlib.deflateSync(plain, opt), Format.ZLIB);

// ---- many small streams back to back (40..1040 bytes of plain text each) ----
if (all.length) {
  const src = all[files.indexOf('samba')], parts = []; let plainTotal = 0;
  for (let i = 0; i < 20000; i++) { const n = 40 + r.int(1000), o = r.int(src.length - n); parts.push(zlib.deflateSync(src.subarray(o, o + n))); plainTotal += n; }
  const cat = Buffer.concat(parts), offs = []; { let o = 0; for (const p of parts) { offs.push(o); o += p.length; } offs.push(o); }
  const res = { name: '20,000 small zlib streams back to back', 'compressed MiB': +(cat.length / MiB).toFixed(2), 'plain MiB': +(plainTotal / MiB).toFixed(2) };
  const fmt = (ms) => `${(cat.length / MiB / ms * 1000).toFixed(0)} MiB/s in, ${(parts.length / ms).toFixed(0)}k streams/s`;
  for (const [kn, k] of Object.entries(K)) {
    res[`wasm ${kn} (finds each end itself)`] = fmt(best(() => {
      k.reset(); let pos = k.push(cat, 0), n = 0;
      for (;;) {
        let rc = k.startWith(Format.ZLIB, F_DISCARD, -1, 0, 1 << 18);
        while (rc !== 0) { if (rc === 1) { if (pos >= cat.length) break; pos += k.push(cat, pos); } else if (rc < 0) throw new Error('rc ' + rc); rc = k.step(1 << 18); }
        if (rc !== 0) break; n++;
        if (k.inAvail === 0) { if (pos >= cat.length) break; pos += k.push(cat, pos); }
      }
      if (n !== parts.length) throw new Error('count ' + n);
    }));
  }
  res['node inflateSync per stream (ends given)'] = fmt(best(() => { for (let i = 0; i < parts.length; i++) zlib.inflateSync(cat.subarray(offs[i], offs[i + 1])); }));
  res['pako per stream (finds each end itself)'] = fmt(best(() => { let o = 0, n = 0; while (o < cat.length) { const inf = new pako.Inflate(); inf.onData = () => {}; inf.push(cat.subarray(o, Math.min(cat.length, o + 4096)), false); if (!inf.ended || inf.err) throw new Error('pako'); o += inf.strm.total_in; n++; } if (n !== parts.length) throw new Error('pako count'); }));
  results.small = res; console.log(JSON.stringify(res));
}
// ---- checksums ----
{
  const d = (all.length ? Buffer.concat(all) : r.bytes(32 * MiB)).subarray(0, 32 * MiB), res = { name: 'checksums over 32 MiB (MiB/s)' };
  const mb = (ms) => +(d.length / MiB / (ms / 1000)).toFixed(0);
  for (const [kn, k] of Object.entries(K)) { res[`adler32 wasm ${kn}`] = mb(best(() => k.adler32(d))); res[`crc32 wasm ${kn}`] = mb(best(() => k.crc32(d))); }
  res['crc32 node zlib (native)'] = mb(best(() => zlib.crc32(d)));
  results.checksums = res; console.log(JSON.stringify(res));
}
if (jsonArg) fs.writeFileSync(jsonArg.slice(7), JSON.stringify(results, null, 1));
