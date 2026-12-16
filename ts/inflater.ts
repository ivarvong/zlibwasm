// wat-inflate: typed wrapper around the hand-written wasm inflater
// (build/inflate.wasm or build/inflate.simd.wasm).
//
// Works unchanged in Node, browsers, Cloudflare Workers and Durable Objects:
// the caller passes a compiled WebAssembly.Module (Workers:
// `import mod from './inflate.wasm'`).  One Inflater = one wasm instance =
// one stream at a time = 196,608 bytes of linear memory, fixed.
//
// The step API allocates nothing: `mem` is one Uint8Array over the wasm
// memory (which never grows, so the view never detaches) and all results are
// read from a small result block inside that memory.

export const Format = Object.freeze({ ZLIB: 0, RAW: 1, GZIP: 2 });
export const Status = Object.freeze({ DONE: 0, NEED_INPUT: 1, AGAIN: 2 });
/** flag bits for the positional (zero-allocation) init/start variants */
export const F_CRC_INPUT = 1, F_DISCARD = 2, F_EXACT = 4;

export const ERROR_MESSAGES: Record<number, string> = {
  [-1]: 'zlib: bad header', [-2]: 'zlib: preset dictionary not supported', [-3]: 'deflate: invalid block type',
  [-4]: 'deflate: invalid stored block lengths', [-5]: 'deflate: too many length or distance symbols',
  [-6]: 'deflate: invalid code lengths set', [-7]: 'deflate: invalid bit length repeat',
  [-8]: 'deflate: missing end-of-block code', [-9]: 'deflate: invalid literal/lengths set',
  [-10]: 'deflate: invalid distances set', [-11]: 'deflate: invalid literal/length code',
  [-12]: 'deflate: invalid distance code', [-13]: 'deflate: invalid distance too far back',
  [-14]: 'incorrect data check', [-15]: 'output exceeds the limit', [-16]: 'stream ended short of the expected size',
  [-17]: 'gzip: bad header', [-18]: 'gzip: header crc mismatch', [-19]: 'gzip: incorrect length check',
  [-60]: 'api misuse', [1]: 'unexpected end of input',
};
export class InflateError extends Error {
  code: number;
  constructor(code: number) { super(ERROR_MESSAGES[code] ?? `inflate error ${code}`); this.code = code; this.name = 'InflateError'; }
}

export interface InitOptions {
  /** fail with code -15 as soon as the output would exceed this many bytes */
  maxOutput?: number;
  /** like maxOutput, and additionally fail with -16 if the stream ends short of it */
  expectedSize?: number;
  /** decode and verify, but report no output (boundary finding) */
  discard?: boolean;
  /** keep a CRC-32 of exactly the input bytes the stream consumed (see crcIn) */
  crcInput?: boolean;
  /** consume this many already-buffered input bytes first, as an opaque prefix (part of crcIn, not of totalIn) */
  skipInput?: number;
}
export type Sink = (mem: Uint8Array, ptr: number, len: number) => void;

interface Exports {
  memory: WebAssembly.Memory;
  IN: WebAssembly.Global; IN_SIZE: WebAssembly.Global; RES: WebAssembly.Global; MEM_SIZE: WebAssembly.Global;
  in_begin(): number; in_wptr(): number; in_commit(n: number): number; in_skip(n: number): number; in_reset(): void;
  inf_init(format: number, flags: number, limit: number, skip: number): number;
  inf_step(budget: number): number;
  inf_start(format: number, flags: number, limit: number, skip: number, budget: number): number;
  adler32(adler: number, ptr: number, len: number): number;
  crc32(crc: number, ptr: number, len: number): number;
  stat?(i: number): number; stat_reset?(): void;
}

const R_IN_POS = 0, R_IN_END = 1, R_OUT_PTR = 2, R_OUT_LEN = 3, R_TIN_LO = 4, R_TIN_HI = 5, R_TOUT_LO = 6, R_TOUT_HI = 7, R_CRC = 8, R_CHECK = 9;

export class Inflater {
  readonly instance: WebAssembly.Instance;
  /** raw wasm exports (advanced use) */
  readonly x: Exports;
  /** the whole wasm memory; output and unread input are ranges of it */
  readonly mem: Uint8Array;
  /** capacity of the input region in bytes */
  readonly inputCapacity: number;
  /** total wasm memory of this instance in bytes */
  readonly memoryBytes: number;
  /** default work budget per step (bytes in + bytes out) */
  budget = 1 << 16;
  private readonly r: Uint32Array;

  /** `imports` exists only for the test-suite's sanitizer build; the real module imports nothing. */
  constructor(module: WebAssembly.Module, imports: WebAssembly.Imports = {}) {
    this.instance = new WebAssembly.Instance(module, imports);
    this.x = this.instance.exports as unknown as Exports;
    this.mem = new Uint8Array(this.x.memory.buffer);
    this.r = new Uint32Array(this.x.memory.buffer, this.x.RES.value, 12);
    this.inputCapacity = this.x.IN_SIZE.value; this.memoryBytes = this.x.MEM_SIZE.value;
  }

  // ---- stream control ----
  /** Begin a new stream.  Buffered input is kept (streams can be back to back); see reset(). */
  init(format: number = Format.ZLIB, o: InitOptions = {}): void {
    const exact = o.expectedSize !== undefined;
    this.initWith(format, (o.crcInput ? F_CRC_INPUT : 0) | (o.discard ? F_DISCARD : 0) | (exact ? F_EXACT : 0),
                  exact ? o.expectedSize! : o.maxOutput ?? -1, o.skipInput ?? 0);
  }
  /** Positional init (no options object).  limit < 0: none. */
  initWith(format: number, flags: number, limit: number, skip: number): void {
    if (this.x.inf_init(format, flags, limit, skip) !== 0) throw new RangeError('skipInput exceeds the buffered input');
  }
  /** initWith + the first step in a single wasm call.  Returns a status (or -60 on misuse). */
  startWith(format: number, flags: number, limit: number, skip: number, budget: number = this.budget): number {
    return this.x.inf_start(format, flags, limit, skip, budget);
  }
  /** Drop all buffered input (use before an unrelated stream). */
  reset(): void { this.x.in_reset(); }

  // ---- input ----
  /** Copy src[off, end) into the input region; returns the number of bytes taken (0 if the region is full). */
  push(src: Uint8Array, off = 0, end = src.length): number {
    const x = this.x, cap = x.in_begin();
    let n = end - off; if (n > cap) n = cap;
    if (n <= 0) return 0;
    this.mem.set(off === 0 && n === src.length ? src : src.subarray(off, off + n), x.in_wptr());
    x.in_commit(n);
    return n;
  }
  /** unread input is mem[inPos, inEnd) */
  get inPos(): number { return this.r[R_IN_POS]; }
  get inEnd(): number { return this.r[R_IN_END]; }
  get inAvail(): number { return this.r[R_IN_END] - this.r[R_IN_POS]; }
  /** Consume n unread input bytes without inflating them. */
  skip(n: number): void { if (this.x.in_skip(n) !== 0) throw new RangeError('skip exceeds the buffered input'); }

  // ---- stepping ----
  /**
   * Do a bounded amount of work: at most `budget` input bytes consumed and
   * at most `budget` output bytes produced.  Returns Status.DONE,
   * Status.NEED_INPUT (input region empty), Status.AGAIN (take the output
   * and call again) or a negative error code (sticky until the next init).
   * The output of this call is mem[outPtr, outPtr+outLen); it stays valid
   * until the next step/init.
   */
  step(budget: number = this.budget): number { return this.x.inf_step(budget); }
  get outPtr(): number { return this.r[R_OUT_PTR]; }
  get outLen(): number { return this.r[R_OUT_LEN]; }
  /** Output of the last step as a view (allocates a small view object; use mem/outPtr/outLen to avoid it). */
  output(): Uint8Array { const p = this.r[R_OUT_PTR]; return this.mem.subarray(p, p + this.r[R_OUT_LEN]); }

  // ---- results ----
  /** compressed bytes consumed by this stream so far; exact length of the stream once DONE */
  get totalIn(): number { return this.r[R_TIN_LO] + this.r[R_TIN_HI] * 4294967296; }
  get totalOut(): number { return this.r[R_TOUT_LO] + this.r[R_TOUT_HI] * 4294967296; }
  /** CRC-32 of the consumed input (skipInput prefix + stream), if crcInput was set */
  get crcIn(): number { return this.r[R_CRC]; }
  /** Adler-32 (zlib) or CRC-32 (gzip) of the output so far */
  get check(): number { return this.r[R_CHECK]; }

  /**
   * Driver: inflate one stream that starts at data[offset], calling
   * sink(mem, ptr, len) for each output piece.  Returns the final status:
   * DONE, NEED_INPUT (data ended inside the stream) or an error code.
   */
  run(data: Uint8Array, format: number = Format.ZLIB, o: InitOptions & { offset?: number; end?: number; budget?: number; sink?: Sink | null } = {}): number {
    const sink = o.sink ?? null, budget = o.budget ?? this.budget, end = o.end ?? data.length, mem = this.mem, r = this.r, x = this.x;
    let pos = o.offset ?? 0;
    x.in_reset(); this.init(format, o);
    for (;;) {
      const rc = x.inf_step(budget);
      if (sink !== null) { const n = r[R_OUT_LEN]; if (n !== 0) sink(mem, r[R_OUT_PTR], n); }
      if (rc === 2) continue;
      if (rc !== 1) return rc;
      if (pos >= end) return 1;
      pos += this.push(data, pos, end);
    }
  }

  // ---- checksums of host data (copied through the input region; do not call mid-stream) ----
  adler32(data: Uint8Array, adler = 1): number { return this.sum(data, adler, this.x.adler32); }
  crc32(data: Uint8Array, crc = 0): number { return this.sum(data, crc, this.x.crc32); }
  private sum(data: Uint8Array, v: number, f: (v: number, p: number, n: number) => number): number {
    const x = this.x;
    x.in_reset();
    for (let pos = 0; pos < data.length;) {
      const n = this.push(data, pos, data.length);
      v = f(v, this.r[R_IN_POS], n);
      x.in_reset(); pos += n;
    }
    return v >>> 0;
  }
}

export interface InflateResult {
  output: Uint8Array;
  /** exact number of input bytes the stream occupied (from `offset`) */
  consumed: number;
}
/**
 * One-shot helper: inflate the stream at data[offset].  Bytes after the
 * stream are not an error -- `consumed` tells where it ended.  Throws
 * InflateError on corrupt or truncated input.
 */
export function inflateSync(inflater: Inflater, data: Uint8Array, format: number = Format.ZLIB,
                            o: InitOptions & { offset?: number } = {}): InflateResult {
  let out = new Uint8Array(o.expectedSize ?? Math.min(o.maxOutput ?? Infinity, Math.max(1024, data.length * 4))), n = 0;
  const rc = inflater.run(data, format, { ...o, sink: (mem, ptr, len) => {
    if (n + len > out.length) { const b = new Uint8Array(Math.max(out.length * 2, n + len)); b.set(out.subarray(0, n)); out = b; }
    out.set(mem.subarray(ptr, ptr + len), n); n += len;
  } });
  if (rc !== 0) throw new InflateError(rc);
  return { output: n === out.length ? out : out.subarray(0, n), consumed: inflater.totalIn };
}
