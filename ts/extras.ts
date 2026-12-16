// wat-inflate extras: WHATWG TransformStream wrapper, instance pool,
// crc32Combine.
import { Inflater, InflateError, Format } from './inflater.ts';
import type { InitOptions } from './inflater.ts';

export interface StreamResult {
  /** exact number of compressed bytes the stream occupied */
  consumed: number;
  totalOut: number;
  /** input bytes written to the stream after its end (e.g. the next record) */
  leftover: Uint8Array;
}
export interface InflateStream {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** resolves when the writable side is closed; rejects with InflateError on corrupt/truncated input */
  result: Promise<StreamResult>;
}

/**
 * A TransformStream that inflates one zlib / raw-deflate / gzip stream and,
 * unlike DecompressionStream, reports exactly how many input bytes the
 * stream consumed and hands back any trailing input.  The inflater is used
 * exclusively by the stream until it finishes.  Each output chunk is a fresh
 * copy of at most 98,304 bytes; work is done in steps of `budget` bytes.
 */
export function createInflateStream(inflater: Inflater, format: number = Format.ZLIB,
                                    o: InitOptions & { budget?: number } = {}): InflateStream {
  const budget = o.budget ?? 1 << 16;
  let done = false, settle!: (r: StreamResult) => void, fail!: (e: unknown) => void;
  const tail: Uint8Array[] = [];
  const result = new Promise<StreamResult>((res, rej) => { settle = res; fail = rej; });
  result.catch(() => {});
  inflater.reset(); inflater.init(format, o);
  const ts = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (done) { if (chunk.length) tail.push(chunk.slice()); return; }
      let off = 0;
      for (;;) {
        const rc = inflater.step(budget);
        const n = inflater.outLen;
        if (n !== 0) controller.enqueue(inflater.mem.slice(inflater.outPtr, inflater.outPtr + n));
        if (rc === 2) continue;
        if (rc === 1) { if (off >= chunk.length) return; off += inflater.push(chunk, off); continue; }
        if (rc === 0) {
          done = true;
          const p = inflater.inPos, e = inflater.inEnd;
          if (e > p) tail.push(inflater.mem.slice(p, e));
          if (off < chunk.length) tail.push(chunk.slice(off));
          return;
        }
        const err = new InflateError(rc); fail(err); throw err;
      }
    },
    flush() {
      if (!done) { const err = new InflateError(1); fail(err); throw err; }
      let len = 0; for (const t of tail) len += t.length;
      const leftover = new Uint8Array(len); let at = 0; for (const t of tail) { leftover.set(t, at); at += t.length; }
      settle({ consumed: inflater.totalIn, totalOut: inflater.totalOut, leftover });
    },
  });
  return { readable: ts.readable, writable: ts.writable, result };
}

/** Reuses instances (196,608 bytes each) across streams; at most `max` are kept idle. */
export class InflaterPool {
  private readonly idle: Inflater[] = [];
  private readonly module: WebAssembly.Module;
  private readonly max: number;
  created = 0;
  constructor(module: WebAssembly.Module, max = 8) { this.module = module; this.max = max; }
  acquire(): Inflater {
    const k = this.idle.pop();
    if (k) { k.reset(); return k; }
    this.created++;
    return new Inflater(this.module);
  }
  release(k: Inflater): void { if (this.idle.length < this.max) this.idle.push(k); }
  /** Run fn with a pooled inflater. */
  use<T>(fn: (k: Inflater) => T): T { const k = this.acquire(); try { return fn(k); } finally { this.release(k); } }
}

// ---- crc32Combine (zlib's GF(2) matrix method) ----
function gf2Times(mat: Uint32Array, vec: number): number { let sum = 0, i = 0; while (vec) { if (vec & 1) sum ^= mat[i]; vec >>>= 1; i++; } return sum >>> 0; }
function gf2Square(sq: Uint32Array, mat: Uint32Array): void { for (let n = 0; n < 32; n++) sq[n] = gf2Times(mat, mat[n]); }
/** CRC-32 of A||B from crc32(A), crc32(B) and B's length. */
export function crc32Combine(crc1: number, crc2: number, len2: number): number {
  if (len2 <= 0) return crc1 >>> 0;
  const even = new Uint32Array(32), odd = new Uint32Array(32);
  odd[0] = 0xedb88320; for (let n = 1, row = 1; n < 32; n++, row = (row << 1) >>> 0) odd[n] = row;
  gf2Square(even, odd); gf2Square(odd, even);
  crc1 >>>= 0;
  do {
    gf2Square(even, odd); if (len2 % 2) crc1 = gf2Times(even, crc1); len2 = Math.floor(len2 / 2); if (len2 === 0) break;
    gf2Square(odd, even); if (len2 % 2) crc1 = gf2Times(odd, crc1); len2 = Math.floor(len2 / 2);
  } while (len2 !== 0);
  return (crc1 ^ crc2) >>> 0;
}
