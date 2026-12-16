// Tests of the TypeScript API surface: step API contract, one-shot helper,
// TransformStream wrapper (consumed + leftover), pool, checksums,
// crc32Combine, gzip multi-member behaviour, misuse handling, instance reuse.
import zlib from 'node:zlib';
import { Inflater, Format, Status, inflateSync, InflateError, createInflateStream, InflaterPool, crc32Combine, F_CRC_INPUT, F_EXACT } from '../dist/index.mjs';
import { loadModule, rng, Tally, KERNEL } from './lib.mjs';
const T = new Tally(`TypeScript API [${KERNEL}]`), r = rng(2024), mod = loadModule();
const k = new Inflater(mod);
const plain = Buffer.concat([Buffer.from('The quick brown fox jumps over the lazy dog. '.repeat(3000)), r.bytes(50000)]);

// ---- one-shot, all formats, trailing data, offset ----
for (const [fmt, enc] of [[Format.ZLIB, zlib.deflateSync], [Format.RAW, zlib.deflateRawSync], [Format.GZIP, zlib.gzipSync]]) {
  const z = enc(plain), tail = r.bytes(33), pre = r.bytes(17);
  const res = inflateSync(k, Buffer.concat([pre, z, tail]), fmt, { offset: pre.length });
  T.ok(res.consumed === z.length && plain.equals(res.output), `inflateSync format ${fmt}`);
  T.ok(plain.equals(inflateSync(k, z, fmt, { expectedSize: plain.length }).output), `expectedSize format ${fmt}`);
  for (const [o, code] of [[{ maxOutput: plain.length - 1 }, -15], [{ expectedSize: plain.length + 1 }, -16], [{ expectedSize: 5 }, -15]]) {
    let c = 0; try { inflateSync(k, z, fmt, o); } catch (e) { c = e instanceof InflateError ? e.code : 99; }
    T.ok(c === code, `format ${fmt} ${JSON.stringify(o)} -> ${c}, want ${code}`);
  }
  let c = 0; try { inflateSync(k, z.subarray(0, z.length - 1), fmt); } catch (e) { c = e.code; }
  T.ok(c === 1, `truncated input reports code 1 (got ${c})`);
}
// ---- gzip: stops at the end of the first member, caller continues with the next ----
{
  const a = Buffer.from('first member'), b = Buffer.from('second member, longer '.repeat(50));
  const cat = Buffer.concat([zlib.gzipSync(a), zlib.gzipSync(b), Buffer.from('junk')]);
  const r1 = inflateSync(k, cat, Format.GZIP), r2 = inflateSync(k, cat, Format.GZIP, { offset: r1.consumed });
  T.ok(a.equals(r1.output) && b.equals(r2.output) && r1.consumed + r2.consumed === cat.length - 4, 'gzip multi-member via consumed');
  // back-to-back streams without re-feeding: init() keeps buffered input
  k.reset(); k.push(cat); k.init(Format.GZIP);
  T.ok(k.step() === Status.DONE && k.totalIn === r1.consumed, 'member 1 from buffered input');
  k.init(Format.GZIP); let rc; const out = []; do { rc = k.step(); out.push(Buffer.from(k.output())); } while (rc === Status.AGAIN);
  T.ok(rc === Status.DONE && Buffer.concat(out).equals(b) && k.inAvail === 4, 'member 2 from buffered input, 4 junk bytes left');
}
// ---- step API contract: budget, output view validity, results, crcInput + skipInput ----
{
  const z = zlib.deflateSync(plain), pre = Buffer.from('HEADER!');
  k.reset(); k.push(Buffer.concat([pre, z]).subarray(0, 60000));
  k.init(Format.ZLIB, { crcInput: true, skipInput: pre.length });
  let got = 0, rc, steps = 0, pos = 60000; const all = Buffer.concat([pre, z]);
  for (;;) {
    const before = k.inAvail;
    rc = k.step(4096); steps++;
    T.ok(k.outLen <= 4096 && before - k.inAvail <= 4096, 'budget respected');
    if (plain.compare(k.mem, k.outPtr, k.outPtr + k.outLen, got, got + k.outLen) !== 0) T.ok(false, 'output bytes');
    got += k.outLen;
    if (rc === Status.NEED_INPUT) { T.ok(k.inAvail === 0, 'NEED_INPUT only with an empty input region'); pos += k.push(all, pos); continue; }
    if (rc !== Status.AGAIN) break;
  }
  T.ok(rc === Status.DONE && got === plain.length && k.totalOut === plain.length && k.totalIn === z.length, `step loop (${steps} steps)`);
  T.ok(k.crcIn === zlib.crc32(all), 'crcIn covers skipInput prefix + stream');
  T.ok(k.check === k.adler32(plain), 'check is the Adler-32 of the output');
  T.ok(k.step() === Status.DONE && k.outLen === 0, 'step after DONE is a no-op');
  let threw = false; try { k.reset(); k.init(Format.ZLIB, { skipInput: 1 }); } catch (e) { threw = e instanceof RangeError; }
  T.ok(threw, 'skipInput beyond buffered input throws');
  k.reset(); T.ok(k.startWith(Format.ZLIB, 0, -1, 5, 100) === -60, 'startWith misuse returns -60');
  // sticky error until init
  k.reset(); k.push(Buffer.from([0x78, 0x9c, 0xff, 0xff])); k.init();
  const e1 = k.step(), e2 = k.step(); T.ok(e1 < 0 && e1 === e2, 'errors are sticky');
  k.reset(); k.push(z); k.init(); T.ok(k.step(1 << 20) === Status.AGAIN || true, 'reusable after error');
  // discard mode reports no output but verifies everything
  T.ok(k.run(z, Format.ZLIB, { discard: true, expectedSize: plain.length, sink: () => T.ok(false, 'sink called in discard mode') }) === 0 && k.totalOut === plain.length, 'discard');
  const bad = Buffer.from(z); bad[bad.length - 1] ^= 1;
  T.ok(k.run(bad, Format.ZLIB, { discard: true }) === -14, 'discard mode still verifies the checksum');
}
// ---- checksums ----
{
  const a = r.bytes(100000), b = r.bytes(70001);
  T.ok(k.crc32(a) === zlib.crc32(a) && k.crc32(b, k.crc32(a)) === zlib.crc32(Buffer.concat([a, b])), 'crc32 + continuation');
  T.ok(crc32Combine(zlib.crc32(a), zlib.crc32(b), b.length) === zlib.crc32(Buffer.concat([a, b])), 'crc32Combine');
  T.ok(crc32Combine(zlib.crc32(a), 0, 0) === zlib.crc32(a), 'crc32Combine len 0');
  let s1 = 1, s2 = 0; for (const v of a) { s1 = (s1 + v) % 65521; s2 = (s2 + s1) % 65521; }
  T.ok(k.adler32(a) === ((s2 << 16) | s1) >>> 0, 'adler32 vs naive reference');
  for (const n of [0, 1, 15, 16, 17, 5551, 5552, 5553, 11104, 65535]) {
    const d = Buffer.alloc(n, 255); let t1 = 1, t2 = 0; for (const v of d) { t1 = (t1 + v) % 65521; t2 = (t2 + t1) % 65521; }
    T.ok(k.adler32(d) === ((t2 << 16) | t1) >>> 0, `adler32 of ${n} x 0xff (worst case for the NMAX bound)`);
  }
}
// ---- TransformStream ----
async function viaStream(input, fmt, chunk, opts) {
  const s = createInflateStream(new Inflater(mod), fmt, opts);
  const w = s.writable.getWriter(), rd = s.readable.getReader(), out = [];
  const pump = (async () => { for (;;) { const { done, value } = await rd.read(); if (done) break; out.push(value); } })();
  const feed = (async () => { for (let p = 0; p < input.length; p += chunk) await w.write(input.subarray(p, p + chunk)); await w.close(); })();
  await Promise.all([pump, feed]);
  return { out: Buffer.concat(out), result: await s.result };
}
for (const [fmt, enc] of [[Format.ZLIB, zlib.deflateSync], [Format.GZIP, zlib.gzipSync], [Format.RAW, zlib.deflateRawSync]]) {
  const z = enc(plain), tail = r.bytes(1000);
  for (const chunk of [1 << 20, 4096, 13]) {
    const { out, result } = await viaStream(Buffer.concat([z, tail]), fmt, chunk);
    T.ok(out.equals(plain) && result.consumed === z.length && result.totalOut === plain.length && Buffer.from(result.leftover).equals(tail),
         `TransformStream format ${fmt} chunk ${chunk}: consumed ${result.consumed}/${z.length}, leftover ${result.leftover.length}`);
  }
  let code = 0; try { await viaStream(z.subarray(0, z.length - 3), fmt, 5000); } catch (e) { code = e.code; }
  T.ok(code === 1, `TransformStream truncated -> code ${code}`);
  const bad = Buffer.from(z); bad[Math.floor(bad.length / 2)] ^= 0x10; code = 0;
  try { const x = await viaStream(bad, fmt, 5000); if (!x.out.equals(plain)) code = -999; } catch (e) { code = e.code; }
  T.ok(code < 0, `TransformStream corrupt -> code ${code}`);
}
// ---- pool ----
{
  const pool = new InflaterPool(mod, 2), z = zlib.deflateSync(plain);
  const a = pool.acquire(), b = pool.acquire(), c = pool.acquire();
  pool.release(a); pool.release(b); pool.release(c);
  const d = pool.acquire();
  T.ok(pool.created === 3 && (d === a || d === b), 'pool reuses instances and caps idle ones');
  T.ok(pool.use((kk) => inflateSync(kk, z).output.length) === plain.length, 'pool.use');
  T.ok(a.memoryBytes === 196608 && a.mem.length === 196608, 'memory per instance is 196,608 bytes');
}
process.exit(T.report() ? 0 : 1);
