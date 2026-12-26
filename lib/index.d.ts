/**
 * How a stream is wrapped. `zlib` is RFC 1950, which HTTP and the web's
 * DecompressionStream call "deflate". `gzip` is one member of RFC 1952.
 * `raw` is bare deflate, RFC 1951, with no header and no checksum.
 */
export type Format = 'zlib' | 'gzip' | 'raw';

export type InflateErrorCode =
  /** The input ended inside the stream. With more input it might be fine. */
  | 'TRUNCATED'
  /** No more input can help. */
  | 'CORRUPT'
  /** zlib only: the stream was made with a preset dictionary. */
  | 'NEEDS_DICTIONARY'
  /** More output than `maxOutput`. */
  | 'OUTPUT_LIMIT'
  /** The output is shorter or longer than `expectedSize`. */
  | 'SIZE_MISMATCH'
  /** Input after the end, where none belongs. */
  | 'TRAILING_DATA';

export class InflateError extends Error {
  constructor(code: InflateErrorCode, detail?: string);
  readonly name: 'InflateError';
  readonly code: InflateErrorCode;
}

// ---- buffers ---------------------------------------------------------------

export interface InflateOptions {
  /** Where in `data` the stream starts. Default 0. */
  offset?: number;
  /** Fail with OUTPUT_LIMIT rather than produce more bytes than this. Default 32 MiB, `Infinity` for no limit. */
  maxOutput?: number;
  /**
   * Fail with SIZE_MISMATCH unless the output has exactly this many bytes. That
   * does not lift the limit, because such a size often comes from where the data
   * comes from: for more than 32 MiB set `maxOutput` as well.
   */
  expectedSize?: number;
}

export interface Inflated {
  /** A buffer of its own, exactly as long as the output. */
  output: Uint8Array<ArrayBuffer>;
  /** How many bytes of input the stream took up. What follows it starts at `offset + consumed`. */
  consumed: number;
}

/** Inflate the one stream that starts at `offset`. Input after it is not an error; `consumed` says where it ends. Given more than 16 KiB of input and no `expectedSize`, it keeps up to 8 MiB of memory for the next call. */
export function inflateSync(data: Uint8Array | ArrayBufferLike | ArrayBufferView, format: Format, options?: InflateOptions): Inflated;

/**
 * Inflate a whole .gz file: all its members, one after the other. Zero bytes
 * between or after them are padding; anything else fails with TRAILING_DATA,
 * except what begins with the byte 0x1f, which is read as another member.
 * `maxOutput`, by default 32 MiB and `Infinity` for no limit, is for all members together.
 */
export function gunzipSync(data: Uint8Array | ArrayBufferLike | ArrayBufferView, options?: { maxOutput?: number }): Uint8Array<ArrayBuffer>;

// ---- streams ---------------------------------------------------------------

export interface InflateStreamOptions {
  /** Fail with OUTPUT_LIMIT rather than produce more bytes than this. Default: no limit. */
  maxOutput?: number;
  /** Fail with SIZE_MISMATCH unless the output has exactly this many bytes. */
  expectedSize?: number;
  /**
   * Receives every byte written after the end of the stream, in order. The
   * readable side then closes at the end of the stream and does not wait for
   * the writable side. If this returns a promise, the writer waits for it.
   * If it throws or its promise is rejected, that error goes to the writer
   * alone: `result` and the readable side have ended by then, without one.
   * `pipeThrough` drops the writer's errors; `pipeTo` reports them.
   * Without this option such bytes fail with TRAILING_DATA.
   */
  onTrailing?: (bytes: Uint8Array<ArrayBuffer>) => unknown;
}

export interface StreamResult {
  /** How many bytes of input the stream took up. */
  consumed: number;
  produced: number;
}

/**
 * Works with `pipeThrough`. Output is made only when it is read, so a write
 * settles only once a reader has had what came before: read and write side by
 * side, not one after the other.
 */
export interface InflateStream {
  /** Chunks of at most 64 KiB, each a buffer of its own, made only as they are read. */
  readable: ReadableStream<Uint8Array<ArrayBuffer>>;
  /**
   * Takes Uint8Array, ArrayBuffer and other views. A chunk may be reused when
   * its write has settled. The write of a chunk that is bad fails, with the
   * same error as `readable`.
   */
  writable: WritableStream<Uint8Array | ArrayBufferLike | ArrayBufferView>;
  /** Settles when `readable` does: at its end, or with its error, or with the reason of a cancel or abort. */
  result: Promise<StreamResult>;
}

/** Inflate one stream. */
export function inflateStream(format: Format, options?: InflateStreamOptions): InflateStream;

/** Inflate a whole .gz file, as `gunzipSync` does. `maxOutput` has no default here. */
export function gunzipStream(options?: { maxOutput?: number }): InflateStream;

// ---- steps -----------------------------------------------------------------

export interface StartOptions {
  /** Fail with OUTPUT_LIMIT rather than produce more bytes than this. Default: no limit. */
  maxOutput?: number;
  /** Fail with SIZE_MISMATCH unless the output has exactly this many bytes. */
  expectedSize?: number;
  /** Keep a CRC-32 of the input the stream consumes, in `inputCrc`. A number is the CRC to continue from. */
  inputCrc?: boolean | number;
}

/**
 * A decoder you drive yourself: push input, take steps, use the output. One
 * inflater handles any number of streams, one at a time, and occupies 192 KiB
 * that never grow.
 *
 * ```js
 * const inflater = new Inflater();
 * inflater.start('zlib', { maxOutput: 1e6 });
 * for (let state; state !== 'done';) {
 *   state = inflater.step();
 *   use(inflater.output);
 *   if (state === 'input') {
 *     if (at === data.length) throw new InflateError('TRUNCATED');
 *     at += inflater.push(data.subarray(at));
 *   }
 * }
 * ```
 */
export class Inflater {
  constructor();

  /**
   * Begin a stream at the first unread byte of input. An earlier stream may be
   * left unfinished. If this throws, there is no stream and no `output`.
   */
  start(format: Format, options?: StartOptions): void;

  /** Copy input in, up to 64 KiB of it unread at a time. Returns how many bytes of `chunk` were taken. */
  push(chunk: Uint8Array): number;

  /**
   * Do a bounded amount of work: read at most `budget` bytes of input and make
   * at most `budget` bytes of output. The default, 65536, is also the most.
   *
   * - `more`: call `step` again
   * - `input`: all input is used up; `push` more, then call `step` again
   * - `done`: the stream is complete and its checksum was right; `unread` is
   *   what follows it
   *
   * Each may come with output. Throws an InflateError if the stream is bad,
   * and again on every call until the next `start`. The first time, `output`
   * is what this step made before it met the error. After any other error, such
   * as the RangeError of a full stack, call `start` or `reset` before anything else.
   */
  step(budget?: number): 'more' | 'input' | 'done';

  /**
   * The output of the last step: a view that the next `step`, `start` or `reset`
   * invalidates. Copy what you keep, and change nothing in it: the decoder goes
   * on to copy from it, so what you write here turns up in later output.
   */
  readonly output: Uint8Array<ArrayBuffer>;
  /** The same output as a range of `memory`, for loops that must not allocate. */
  readonly outputStart: number;
  readonly outputEnd: number;
  readonly memory: Uint8Array<ArrayBuffer>;

  /** Input bytes this stream has used so far; its exact length once `step` has returned `done`. Not meaningful after an error. */
  readonly consumed: number;
  /** Output bytes this stream has made so far. */
  readonly produced: number;
  /** CRC-32 of the consumed input, if `start` was asked for it. */
  readonly inputCrc: number;

  /** Input that was pushed and not used yet: a view that the next `push` invalidates. */
  readonly unread: Uint8Array<ArrayBuffer>;
  /** Drop the first `n` unread bytes, such as a header in front of a stream. */
  skip(n: number): void;
  /** Drop all unread input and the current stream, with its output and counters. */
  reset(): void;
}

// ---- checksums -------------------------------------------------------------

/** CRC-32 as in gzip and PNG. Pass the CRC of what came before as `seed` to continue it. */
export function crc32(data: Uint8Array | ArrayBufferLike | ArrayBufferView, seed?: number): number;
/** Adler-32 as in zlib. Pass the checksum of what came before as `seed` to continue it. */
export function adler32(data: Uint8Array | ArrayBufferLike | ArrayBufferView, seed?: number): number;
/** The CRC-32 of A followed by B, from the CRC-32 of each and the length of B. */
export function crc32Combine(crcA: number, crcB: number, lengthB: number): number;
