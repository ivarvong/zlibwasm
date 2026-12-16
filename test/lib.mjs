import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const KERNEL = process.env.KERNEL || 'inflate';   // 'inflate' (scalar) or 'inflate.simd'
export function loadModule(name = KERNEL) {
  return new WebAssembly.Module(fs.readFileSync(path.join(ROOT, 'build', name + '.wasm')));
}
/** xorshift32 PRNG, deterministic across runs. */
export function rng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
  next.int = (n) => next() % n;
  next.bytes = (n) => { const b = Buffer.allocUnsafe(n); for (let i = 0; i < n; i++) b[i] = next() & 255; return b; };
  return next;
}

export class Tally {
  constructor(name) { this.name = name; this.pass = 0; this.fail = 0; this.msgs = []; }
  ok(cond, msg) { if (cond) this.pass++; else { this.fail++; if (this.msgs.length < 20) this.msgs.push(typeof msg === 'function' ? msg() : msg); } return cond; }
  report(extra = '') {
    console.log(`${this.fail ? 'FAIL' : 'PASS'} ${this.name}: ${this.pass} checks passed, ${this.fail} failed ${extra}`);
    for (const m of this.msgs) console.log('   ' + m);
    return this.fail === 0;
  }
}

/**
 * Drive the inflater over `data` with caller-chosen input chunk sizes and
 * budgets (format 0 zlib, 1 raw, 2 gzip; flags 1 crc-in, 2 discard, 4 exact).  nextChunk()/nextBudget() return sizes; onOut(mem, ptr, n) sees
 * every output piece.  Also enforces the progress contract: a call that
 * returns AGAIN must have consumed input or produced output.
 */
export function runInflate(k, data, format, { limit = -1, flags = 0, nextChunk = () => 65536, nextBudget = () => 1 << 20, onOut = null, maxCalls = Infinity } = {}) {
  const x = k.x, mem = k.mem;
  x.in_reset(); x.inf_init(format, flags, limit, 0);
  let pos = 0, outLen = 0, calls = 0, stalls = 0, produced = 0;
  for (;;) {
    const availBefore = x.in_avail();
    const b = nextBudget();
    const rc = x.inf_step(b);
    calls++;
    const n = x.out_len();
    const used = availBefore - x.in_avail();
    // progress is judged on total_out, so that discard mode (which reports no output) is covered too
    const tout = x.inf_total_out(), made = tout - produced; produced = tout;
    if (made > b || used > b || n > made) throw new Error(`budget exceeded: budget ${b}, in ${used}, out ${made}`);
    if (n) { if (onOut) onOut(mem, x.out_ptr(), n, outLen); outLen += n; }
    if (rc === 2) { if (made === 0 && used === 0) { if (++stalls > 2) throw new Error('no progress on AGAIN'); } else stalls = 0; if (calls > maxCalls) throw new Error('too many calls'); continue; }
    if (rc !== 1) return { rc, consumed: x.inf_total_in(), outLen, calls };
    if (x.in_avail() !== 0) throw new Error('NEED_INPUT with input available');
    if (pos >= data.length) return { rc: 1, consumed: x.inf_total_in(), outLen, calls };
    let c = nextChunk(); if (c > data.length - pos) c = data.length - pos;
    pos += k.push(data, pos, pos + c);
  }
}
