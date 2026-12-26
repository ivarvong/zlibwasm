// The library, without the WebAssembly module: index.js and workerd.js supply
// that, each in the way its platform allows. Types and API docs: index.d.ts.

/** @import * as Api from './index.js' */

// ---- errors ----------------------------------------------------------------

/** @type {Record<Api.InflateErrorCode, string>} */
const MESSAGES = {
  TRUNCATED: 'the input ends inside the stream',
  CORRUPT: 'the stream is corrupt',
  NEEDS_DICTIONARY: 'the stream needs a preset dictionary, which is not supported',
  OUTPUT_LIMIT: 'the output is larger than maxOutput',
  SIZE_MISMATCH: 'the output does not have the expected size',
  TRAILING_DATA: 'there is input after the end of the stream',
};
// what `step` in src/inflate.wat returns when it is negative
/** @type {Record<number, string>} */
const CORRUPT = {
  [-1]: 'bad header', [-3]: 'bad block type', [-4]: 'stored block length and its complement disagree',
  [-5]: 'too many length or distance codes', [-6]: 'bad code-length code', [-7]: 'bad repeat of a code length',
  [-8]: 'block without an end code', [-9]: 'bad literal/length code', [-10]: 'bad distance code',
  [-11]: 'bits that are no literal or length', [-12]: 'bits that are no distance',
  [-13]: 'distance reaches back before the start', [-14]: 'checksum does not match', [-16]: 'length does not match',
};

export class InflateError extends Error {
  /** @param {Api.InflateErrorCode} code @param {string} [detail] */
  constructor(code, detail) {
    super(detail ? `${MESSAGES[code]}: ${detail}` : MESSAGES[code]);
    this.name = 'InflateError';
    this.code = code;
  }
}

// ---- arguments -------------------------------------------------------------

/** the numbers `start` takes; see "formats" in src/inflate.wat */
const FORMATS = new Map([['zlib', 0], ['gzip', 1], ['raw', 2]]);

/** @param {string} name @param {number | undefined} value @param {number} otherwise */
function size(name, value, otherwise) {
  if (value === undefined) return otherwise;
  if (value !== Infinity && !(Number.isSafeInteger(value) && value >= 0)) throw new RangeError(`${name} must be a whole number of bytes, got ${value}`);
  return value;
}

/** Refuses options that nobody reads: a misspelt limit is no limit. @template {object} T @param {T} given @param {string[]} known @returns {T} */
function options(given, known) {
  if (typeof given !== 'object' || given === null) throw new TypeError(`options must be an object, got ${given}`);
  if (Symbol.iterator in given) throw new TypeError('options must be a plain object');
  for (const name in given) if (!known.includes(name)) throw new TypeError(`unknown option ${name}, expected ${known.join(', ')}`);
  return given;
}

/** What the Buffers of Node are made from, if this is Node or something like it. The ones that bundlers put in its place may do as they like. */
const { process: { versions: { node } = {} } = {}, Buffer: { prototype: BUFFER } = {} } = /** @type {any} */ (globalThis);

/**
 * Always a plain Uint8Array: a Buffer's `slice` does not copy, and `subarray`
 * calls a subclass's constructor, whatever that expects. Unless the caller is
 * fine with a Buffer as it is, because that view takes longer than a small stream
 * can afford.
 * @param {any} data @returns {Uint8Array}
 */
function bytes(data, orBuffer = false) {
  const view = ArrayBuffer.isView(data), buffer = view ? data.buffer : data;
  // by name, because a buffer may come from another realm
  if (!view && !/^\[object (Shared)?ArrayBuffer\]$/.test(Object.prototype.toString.call(buffer))) throw new TypeError(`expected a Uint8Array or ArrayBuffer, got ${data === null ? 'null' : typeof data}`);
  if (/** @type {any} */ (buffer).detached) throw new TypeError('the ArrayBuffer is detached');
  // A view that its buffer has become too short for says that it is empty, and so do detached ones where `detached` is not known. `keys` is stricter.
  if (view && /** @type {any} */ (data).length === 0) try { Uint8Array.prototype.keys.call(data); } catch { throw new TypeError('the view does not fit its ArrayBuffer, which was detached or resized'); }
  const prototype = view && Object.getPrototypeOf(data);
  if (prototype === Uint8Array.prototype || (orBuffer && node && prototype === BUFFER)) return /** @type {any} */ (data);
  const all = view ? new Uint8Array(buffer, data.byteOffset, data.byteLength) : new Uint8Array(buffer);
  if (all.buffer !== buffer) throw new TypeError('expected a Uint8Array or ArrayBuffer, got something that calls itself one');
  return all;
}

/** What a typed array really is: a property of its own with such a name may say anything, and do anything. @param {string} name @returns {(view: Uint8Array) => any} */
const truth = (name) => Function.prototype.call.bind(/** @type {any} */ (Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), name)).get);
const lengthOf = truth('length'), bufferOf = truth('buffer'), offsetOf = truth('byteOffset');

/** @param {string} name @param {unknown} value */
function checked32(name, value) {
  if (!(Number.isInteger(value) && Number(value) >= 0 && Number(value) < 2 ** 32)) throw new RangeError(`${name} must be an unsigned 32-bit number, got ${value}`);
  return Number(value);
}

// ---- the step API ----------------------------------------------------------

/** @type {() => WebAssembly.Module} */
let compile;
/** @type {WebAssembly.Module | undefined} */
let compiled;
/**
 * How the streams share the event loop. A stream takes a step right away if its lane is `free`, or gives it to `wait`, which calls it after a
 * turn. `left` is what the streams of the lane may still do before that, all together, in bytes.
 * @typedef {{ left: number, free(): boolean, wait(step: () => void): void }} Lane
 */
/** One for the streams that have not done much yet, and one for the others, so that a small one never stands behind a large one. @type {Lane[]} */
let lanes;
/** After so much work a stream changes to the second lane. */
const MUCH = 2 ** 22;
/** Called once by the platform's entry file. @param {() => WebAssembly.Module} module @param {Lane[]} [how] */
export const provide = (module, how = Array(2).fill({ left: 0, free: () => true })) => { compile = module; lanes = how; };

/** Checksum of host data, through an inflater that is not in use. @type {(inflater: Inflater, kind: 'crc32' | 'adler32', data: Uint8Array, seed: number) => number} */
let checksum;
/** So much more room for output, or false. Only for inflaters that never leave this file: those of others have their memory for good. @type {(inflater: Inflater, pages: number) => boolean} */
let grow;

export class Inflater {
  /** @type {any} */ #wasm;
  /** the result block, laid out at $report in src/inflate.wat @type {Uint32Array} */ #result;
  #started = false;
  #expected = -1;
  #limit = Infinity;

  /** @param {any} [wasm] exports of another build of the module, for the tests */
  constructor(wasm = new WebAssembly.Instance(compiled ??= compile()).exports) {
    this.#wasm = wasm;
    /** @type {{ buffer: ArrayBuffer }} */ const { buffer } = this.#wasm.memory;
    this.memory = new Uint8Array(buffer);
    this.#result = new Uint32Array(buffer, this.#wasm.result.value, 10);
    this.#wasm.begin(); // fills in the input cursor
  }

  /** @param {Api.Format} format @param {Api.StartOptions} [given] */
  start(format, given = {}) {
    this.#forget(); // if an argument is refused there is no stream
    const { maxOutput, expectedSize, inputCrc = false } = options(given, ['maxOutput', 'expectedSize', 'inputCrc']);
    const f = FORMATS.get(format);
    if (f === undefined) throw new TypeError(`format must be 'zlib', 'gzip' or 'raw', got ${String(format)}`);
    const most = size('maxOutput', maxOutput, Infinity), exactly = size('expectedSize', expectedSize, -1);
    if (exactly === Infinity) throw new RangeError('expectedSize must be a whole number of bytes, got Infinity');
    const crc = typeof inputCrc === 'boolean' ? 0 : checked32('inputCrc', inputCrc);
    if (exactly > most) throw new InflateError('OUTPUT_LIMIT', `${exactly} bytes expected, ${most} allowed`);
    this.#wasm.start(f, exactly < 0 ? most : exactly, inputCrc === false ? 0 : 1, crc);
    this.#expected = exactly;
    this.#limit = most;
    this.#started = true;
  }

  /** @param {Uint8Array} chunk */
  push(chunk) {
    const input = bytes(chunk, true), length = lengthOf(input), n = Math.min(this.#wasm.begin(), length); // more than was copied would be what others have left here
    // `subarray` has a cost, but its length is fixed. That of a view of a shared buffer that another thread grows is not.
    this.memory.set(n === length && !(/** @type {any} */ (input.buffer).growable) ? input : input.subarray(0, n), this.#result[1]);
    this.#wasm.commit(n);
    return n;
  }

  step(budget = 65536) {
    if (!this.#started) throw new Error('call start() before step()');
    if (!(Number.isInteger(budget) && budget >= 1)) throw new RangeError(`budget must be a whole number of bytes, at least 1, got ${String(budget)}`);
    const status = this.#wasm.step(Math.min(budget, 65536));
    if (status === 2) return 'more';
    if (status === 1) return 'input';
    if (status === 0) {
      if (this.#expected >= 0 && this.produced !== this.#expected) throw new InflateError('SIZE_MISMATCH', `${this.produced} bytes, not ${this.#expected}`);
      return 'done';
    }
    if (status === -2) throw new InflateError('NEEDS_DICTIONARY');
    if (status === -15) throw this.#expected < 0 ? new InflateError('OUTPUT_LIMIT', `more than ${this.#limit} bytes`) : new InflateError('SIZE_MISMATCH', `more than ${this.#expected} bytes`);
    throw new InflateError('CORRUPT', CORRUPT[status]);
  }

  get outputStart() { return this.#result[2]; }
  get outputEnd() { return this.#result[3]; }
  get output() { return this.memory.subarray(this.#result[2], this.#result[3]); }

  get consumed() { return this.#result[4] + this.#result[5] * 2 ** 32; }
  get produced() { return this.#result[6] + this.#result[7] * 2 ** 32; }
  get inputCrc() { return this.#result[8]; }

  get unread() { return this.memory.subarray(this.#result[0], this.#result[1]); }
  /** @param {number} n */
  skip(n) {
    const most = this.#result[1] - this.#result[0];
    if (!(Number.isInteger(n) && n >= 0 && n <= most)) throw new RangeError(`cannot skip ${n} bytes, ${most} are unread`);
    this.#wasm.skip(n);
  }
  reset() {
    this.#wasm.skip(this.#result[1] - this.#result[0]);
    // A call that ran out of stack half-way may have left more input than #result says. The module knows.
    this.#wasm.skip(65536 - this.#wasm.begin());
    this.#forget();
  }
  /** No stream, and nothing to be seen of the last one: no output, no counters. */
  #forget() {
    this.#started = false;
    for (let i = 2; i < 10; i++) this.#result[i] = 0; // faster than fill
  }

  static {
    grow = (inflater, pages) => {
      const wasm = inflater.#wasm;
      if (wasm.grow(pages) === 0) return false;
      // The views from before are empty now. `memory` comes last: if there is no stack left for these, `release` sees that it is empty.
      inflater.#result = new Uint32Array(wasm.memory.buffer, wasm.result.value, 10);
      inflater.memory = new Uint8Array(wasm.memory.buffer);
      return true;
    };
    checksum = (inflater, kind, data, seed) => {
      inflater.reset();
      for (let at = 0, length = lengthOf(data); at < length;) {
        const n = inflater.push(at ? data.subarray(at) : data);
        seed = inflater.#wasm[kind](seed, inflater.#result[0], n);
        inflater.skip(n);
        at += n;
      }
      return seed >>> 0;
    };
  }
}

// ---- instances for the functions below --------------------------------------
// An instance costs 192 KiB and some 50 microseconds, in Bun more than a millisecond, and a small stream takes less. So up to 16 idle ones are kept, 3 MiB.
// They never leave this file, and whoever releases one must not touch it again.

/** @type {Inflater[]} */
const idle = [];
const acquire = () => idle.pop() ?? new Inflater();
/**
 * One more, whose memory has grown, for `inflateSync` with much input and output of unknown size. What fits there is copied once
 * and not twice, and no window has to move. It stays, because new memory takes longer than the copy that it saves.
 * @type {Inflater | undefined}
 */
let large;
/** Bytes of memory at first, and pages to grow by: a mebibyte at a time. The module stops at 8 of them, see MOST in src/inflate.wat. */
const SMALL = 3 * 65536, GROWTH = 16;
/** How much room a step may use. If there is less than SLIDE it first moves the window, to WINDOW below the end of memory. */
const ROOM = 65536 + 1024, SLIDE = 1024, WINDOW = 90112;
/** @param {Inflater} inflater */
const release = (inflater) => {
  const { length } = inflater.memory;
  if (length > SMALL) { inflater.reset(); large = inflater; } else if (length === SMALL && idle.length < 16) { inflater.reset(); idle.push(inflater); }
};

// ---- one stream, or a whole .gz file -----------------------------------------

/**
 * What the buffer and the stream functions have in common. A decoder is in one
 * of these states after `step`:
 *   more    call `step` again
 *   input   `push` more, or `end` if there is none
 *   done    the stream is over; `unread` holds what followed it
 * When it is `over`, it has no use for what is in its inflater, but for what is
 * unread there, and may go on with another one.
 * @typedef {{ inflater: Inflater, step(): 'more' | 'input' | 'done', end(): void, over: boolean, consumed: number, produced: number }} Decoder
 */

/** @implements {Decoder} */
class OneStream {
  over = false;
  consumed = 0;
  produced = 0;
  /** @param {Inflater} inflater @param {Api.Format} format @param {Api.StartOptions} options */
  constructor(inflater, format, options) {
    this.inflater = inflater;
    inflater.start(format, options);
  }
  step() {
    const state = this.inflater.step();
    if (state === 'done') { this.over = true; this.consumed = this.inflater.consumed; this.produced = this.inflater.produced; }
    return state;
  }
  end() { throw new InflateError('TRUNCATED'); }
}

/**
 * RFC 1952, 2.2: a file is a series of members, one after the other. Zero
 * bytes after a member are padding, as in gzip(1) and Python. Never `done`:
 * another member may always follow, until the input ends.
 * @param {Inflater} inflater @param {{ maxOutput?: number }} options @returns {Decoder}
 */
function gzipFile(inflater, { maxOutput }) {
  const most = size('maxOutput', maxOutput, Infinity);
  inflater.start('gzip', { maxOutput: most });
  return {
    inflater,
    over: false, // between two members, or behind the last
    consumed: 0, produced: 0, // by the members that are over, and padding
    step() {
      const { inflater } = this;
      if (this.over) {
        inflater.start('gzip', { maxOutput: most - this.produced });
        const { unread } = inflater;
        let padding = 0;
        while (padding < unread.length && unread[padding] === 0) padding++;
        inflater.skip(padding);
        this.consumed += padding;
        if (padding === unread.length) return 'input';
        if (unread[padding] !== 0x1f) throw new InflateError('TRAILING_DATA', 'neither a gzip member nor zero padding');
        this.over = false;
      }
      /** @type {'more' | 'input' | 'done'} */
      let state;
      try { state = inflater.step(); } catch (error) {
        // the inflater only knows what is left of the limit
        throw error instanceof InflateError && error.code === 'OUTPUT_LIMIT' ? new InflateError('OUTPUT_LIMIT', `more than ${most} bytes`) : error;
      }
      if (state !== 'done') return state;
      this.over = true;
      this.consumed += inflater.consumed;
      this.produced += inflater.produced;
      return inflater.unread.length ? 'more' : 'input';
    },
    end() { if (!this.over) throw new InflateError('TRUNCATED'); },
  };
}

// ---- buffers in, buffers out ---------------------------------------------------

// Everything is in memory at once here, so a limit always applies. While the
// pieces are joined there are two copies, and twice this still fits in the 128
// MiB of a Cloudflare Worker.
const DEFAULT_LIMIT = 2 ** 25;

/**
 * What the end of a .gz file says the size of its last member is, or -1. Only
 * good for a guess: the file may have more members, or something behind them.
 * @param {Uint8Array} data @param {number} most
 */
function claimed(data, most) {
  const end = lengthOf(data);
  if (end < 18) return -1;
  const size = data[end - 4] + data[end - 3] * 2 ** 8 + data[end - 2] * 2 ** 16 + data[end - 1] * 2 ** 24;
  return size > most ? -1 : size;
}

/**
 * A new array, all of which its caller is about to write. In Node and Bun it holds what was in that memory before, because
 * filling it with zeros would take a good part of the time. So nobody else may see it until all of it is written.
 * @param {number} size @returns {Uint8Array<ArrayBuffer>}
 */
function unwritten(size) {
  const { Buffer } = /** @type {any} */ (globalThis);
  if (typeof Buffer?.allocUnsafeSlow === 'function') {
    const { buffer } = Buffer.allocUnsafeSlow(size);
    if (buffer.byteLength === size) return new Uint8Array(buffer);
  }
  return new Uint8Array(size);
}

/**
 * Blocks for output whose size is not known yet: 64 KiB twice, then double that each time, up to 1 MiB. Memory that has just
 * been used is much faster than new memory, so they are there for the next call too, unless the garbage collector was faster.
 * Not more than KEPT of them, which is 24 MiB: it may not come for a long time. A call that uses them takes them out of here, as
 * with the inflaters: one from inside it would write over what it has there.
 * @type {WeakRef<Uint8Array<ArrayBuffer>[]> | undefined}
 */
let kept;
const KEPT = 28;

/**
 * `expected` is how much output to make room for, or -1. It may be wrong. The memory of the inflater
 * grows if `grows` says so, which needs a decoder for a single stream: no faster than the output, so a limit holds for it as well.
 * @param {Inflater} inflater @param {Decoder} decoder @param {Uint8Array} data @param {number} at @returns {Uint8Array<ArrayBuffer>}
 */
function collect(inflater, decoder, data, at, expected = -1, grows = false) {
  let { memory } = inflater;
  const size = lengthOf(data), given = size - at;
  // if there is much, the stream may be only a small part of it
  at += inflater.push(given > 16384 ? data.subarray(at, at + 4096) : at ? data.subarray(at) : data);
  /** @type {string} */ let state = decoder.step();
  if (state === 'input' && at === size) { decoder.end(); state = 'done'; }
  if (state === 'done') return memory.slice(inflater.outputStart, inflater.outputEnd); // the usual case for small streams

  /** One step more, unless the input is over. */
  const go = () => {
    if (state === 'input' && at === size) { decoder.end(); return false; }
    if (state === 'input') at += inflater.push(data.subarray(at, at + 65536));
    state = decoder.step();
    return true;
  };

  // where the output starts that is still to be taken, and what stays in the module's memory until the end
  let from = inflater.outputStart, first = memory.subarray(0, 0);
  if (grows) {
    for (;;) {
      const room = memory.length - inflater.outputEnd;
      if (room < ROOM && grow(inflater, GROWTH)) memory = inflater.memory;
      else if (room < SLIDE) break;
      go();
      if (state === 'done') {
        const all = memory.subarray(from, inflater.outputEnd), output = unwritten(all.length);
        output.set(all);
        return output;
      }
    }
    first = memory.subarray(from, memory.length - WINDOW);
    from += first.length;
  }

  // Allocate for a claimed size only if the input is long enough to back it:
  // deflate cannot do better than 258 bytes from 2 bits.
  const backed = expected >= 0 && expected <= given * 1032;

  /** what is full, and the one that is being filled @type {Uint8Array<ArrayBuffer>[]} */
  const blocks = [];
  if (backed) try { blocks.push(unwritten(expected)); } catch { /* perhaps nobody needs that much */ }
  /** what `kept` was, and what is in it @type {typeof kept} */
  let ref;
  /** @type {Uint8Array<ArrayBuffer>[] | undefined} */
  let spare;
  let next = 0; // of `spare`
  try {
    const more = () => {
      if (!spare) {
        ref = kept;
        kept = undefined;
        spare = ref?.deref();
        if (!spare) { spare = []; ref = typeof WeakRef === 'function' ? new WeakRef(spare) : undefined; } // not every Worker has it
      }
      const block = spare[next] ??= new Uint8Array(2 ** Math.min(20, 15 + (next || 1)));
      next++;
      blocks.push(block);
      return block;
    };
    let block = blocks[0] ?? more(), used = 0, length = 0;
    for (;; from = inflater.outputStart) {
      for (const end = inflater.outputEnd; from < end;) {
        if (used === block.length) { block = more(); used = 0; }
        const n = Math.min(end - from, block.length - used);
        block.set(memory.subarray(from, from + n), used);
        used += n;
        length += n;
        from += n;
      }
      if (state === 'done' || !go()) break;
    }
    if (length === expected && blocks.length === 1 && !next) return block;
    length += first.length;
    if (spare && length > DEFAULT_LIMIT / 2) spare.length = next; // what others have left and this call did not need would be a third copy
    const output = unwritten(length);
    output.set(first);
    let to = first.length;
    for (const part of blocks) {
      const n = Math.min(part.length, length - to);
      output.set(part.subarray(0, n), to);
      to += n;
    }
    return output;
  } finally {
    if (spare) {
      if (spare.length > KEPT) spare.length = KEPT;
      kept = ref;
    }
  }
}

/** @param {Uint8Array | ArrayBuffer | ArrayBufferView} data @param {Api.Format} format @param {Api.InflateOptions} [given] @returns {Api.Inflated} */
export function inflateSync(data, format, given = {}) {
  const { offset = 0, maxOutput = DEFAULT_LIMIT, expectedSize } = options(given, ['offset', 'maxOutput', 'expectedSize']), input = bytes(data, true), length = lengthOf(input);
  if (!(Number.isInteger(offset) && offset >= 0 && offset <= length)) throw new RangeError(`offset must be within the ${length} bytes of input, got ${offset}`);
  const much = expectedSize === undefined && length - offset > 16384, inflater = (much && large) || acquire();
  if (inflater === large) large = undefined;
  try {
    const decoder = new OneStream(inflater, format, { maxOutput, expectedSize });
    return { output: collect(inflater, decoder, input, offset, expectedSize, much), consumed: decoder.consumed };
  } finally { release(inflater); }
}

/** @param {Uint8Array | ArrayBuffer | ArrayBufferView} data @param {{ maxOutput?: number }} [given] @returns {Uint8Array<ArrayBuffer>} */
export function gunzipSync(data, given = {}) {
  const { maxOutput = DEFAULT_LIMIT } = options(given, ['maxOutput']), input = bytes(data, true), inflater = acquire();
  try {
    return collect(inflater, gzipFile(inflater, { maxOutput }), input, 0, claimed(input, maxOutput));
  } finally { release(inflater); }
}

// ---- streams -------------------------------------------------------------------

/** @param {Api.Format} format @param {Api.InflateStreamOptions} [given] @returns {Api.InflateStream} */
export function inflateStream(format, given = {}) {
  const { onTrailing, maxOutput, expectedSize } = options(given, ['maxOutput', 'expectedSize', 'onTrailing']);
  if (onTrailing !== undefined && typeof onTrailing !== 'function') throw new TypeError('onTrailing must be a function');
  return stream((inflater) => new OneStream(inflater, format, { maxOutput, expectedSize }), onTrailing);
}

/** @param {{ maxOutput?: number }} [given] @returns {Api.InflateStream} */
export function gunzipStream(given = {}) {
  const { maxOutput } = options(given, ['maxOutput']);
  return stream((inflater) => gzipFile(inflater, { maxOutput }));
}

// `queueMicrotask` as it is now: those who replace timers in their tests replace that as well, and then an abort would never come.
const { performance, queueMicrotask } = /** @type {any} */ (globalThis);
/** Milliseconds. It may stand still, as in a Worker. */
const now = () => (performance ? performance.now() : 0);

/** @template T @typedef {{ promise: Promise<T>, resolve(value: T): void, reject(reason: unknown): void }} Deferred */
/** @template T @returns {Deferred<T>} */
function deferred() {
  /** @type {any} */
  const d = {};
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
  return d;
}

/**
 * Output is made only when somebody reads, one step at a time, and a write
 * finishes only when its chunk has been used up. So memory stays bounded,
 * whatever the input expands to.
 * @param {(inflater: Inflater) => Decoder} open
 * @param {(bytes: Uint8Array<ArrayBuffer>) => unknown} [onTrailing]
 * @returns {Api.InflateStream}
 */
function stream(open, onTrailing) {
  /** Only from the first input on: a stream that waits for it should not cost 192 KiB. @type {Inflater} */
  let inflater;
  /** @type {Decoder} */
  let decoder;
  const begin = () => {
    inflater = acquire();
    if (decoder) decoder.inflater = inflater; else decoder = open(inflater);
  };
  const giveBack = () => {
    if (inflater) release(inflater);
    inflater = /** @type {any} */ (undefined);
  };
  /** @type {unknown} */
  let refused;
  // but the arguments are looked at right away
  try { begin(); } catch (error) {
    if (!(error instanceof InflateError)) throw error;
    refused = error; // about the data and not the arguments: goes the way of all such errors
  } finally { giveBack(); }
  decoder = /** @type {any} */ (undefined);

  /** @type {ReadableStreamDefaultController<Uint8Array>} */
  let readableSide;
  /** @type {WritableStreamDefaultController} */
  let writableSide;
  /** @type {Deferred<Api.StreamResult>} */
  const result = deferred();
  result.promise.catch(() => {}); // both streams report the same error, so nobody has to look here
  let running = true;

  /** The end, for any reason, once. @param {() => void} settle */
  const finish = (settle) => {
    if (!running) return;
    running = false;
    settle();
    giveBack();
    decoder = /** @type {any} */ (undefined); // it knows the inflater, and whoever keeps a stream that is over would keep 192 KiB
    chunk = new Uint8Array(0); // and this as well
  };
  /** @param {unknown} error */
  const fail = (error) => finish(() => {
    readableSide.error(error);
    writableSide.error(error);
    writing?.reject(error);
    result.reject(error);
  });
  const succeed = () => finish(() => {
    readableSide.close();
    result.resolve({ consumed: decoder.consumed, produced: decoder.produced });
  });

  // The two sides share these, and no queue: the platform makes one write at a time.
  /** The write in progress. It gets what follows the stream in its chunk. @type {Deferred<Uint8Array<ArrayBuffer> | undefined> & { all: Uint8Array, length: number } | undefined} */
  let writing;
  /** what of its chunk is still to be read */
  let chunk = /** @type {Uint8Array} */ (new Uint8Array(0));
  let ended = false, wake = () => {};

  /** The write in progress is done. @param {Uint8Array<ArrayBuffer>} [rest] */
  const written = (rest) => {
    // A chunk whose buffer went away looks empty, and its bytes would be missing without a word.
    if (writing && writing.all.length !== writing.length) throw new TypeError('the ArrayBuffer of a chunk was detached or resized before its write had settled');
    writing?.resolve(rest);
    writing = undefined;
  };

  /** @type {'more' | 'input' | 'done'} */
  let state = 'input';
  let lane = lanes[0], done = 0;
  /** One step. What it makes is for `pull` to pass on: this may run in the turn of another caller, and whoever is behind a pipe must not. */
  const step = () => {
    const from = now();
    let work = 0;
    try {
      if (state === 'input') {
        if (!inflater) { begin(); work = 16384; }
        const n = inflater.push(chunk);
        work += n;
        chunk = chunk.subarray(n);
      }
      // a step that fails may have made output first; the next one says the same again, without any
      try { state = decoder.step(); } catch (error) { if (!(error instanceof InflateError && inflater.output.length)) throw error; state = 'more'; }
      const output = inflater.output.slice(), { length } = output;
      work += length;
      if (decoder.over && !inflater.unread.length) giveBack(); // perhaps nothing follows, or not for a long time
      return output;
    } finally {
      // The fastest streams go by their bytes, and small ones by what a stream and a step cost besides. Whatever takes longer, such as hostile
      // input or a new instance, goes by the clock, at a millisecond for a MiB.
      const cost = Math.max(Math.max(work, state === 'more' ? 61440 : 0) + 4096, (now() - from) * 2 ** 20);
      lane.left -= cost;
      if ((done += Math.min(cost, MUCH / 4)) > MUCH) lane = lanes[1]; // not after one long step, which may be the garbage collector's doing
    }
  };
  /** The same after a turn of the event loop, if the stream is still there then. @returns {Promise<Uint8Array<ArrayBuffer>>} */
  const later = () => new Promise((resolve, reject) => {
    lane.wait(() => { try { resolve(running ? step() : new Uint8Array(0)); } catch (error) { reject(error); } });
  });
  /**
   * Goes on until there is output, or an end. After an `await` the stream may
   * have been given up, and the inflater may be at work on somebody else's
   * data. So every `await` leads to the top of the loop, which asks for `running`.
   */
  async function pull() {
    try {
      await null; // whoever reads may have next to no stack left, and a microtask begins with an empty one
      while (running) {
        if (state === 'done') {
          const unread = inflater?.unread ?? new Uint8Array(0);
          if (onTrailing) {
            const rest = new Uint8Array(unread.length + chunk.length);
            rest.set(unread);
            rest.set(chunk, unread.length);
            written(rest);
            return succeed();
          }
          if (unread.length || chunk.length) throw new InflateError('TRAILING_DATA');
        }
        if (state !== 'more' && !chunk.length) {
          written();
          if (!ended) { await new Promise((resolve) => { wake = () => resolve(undefined); }); continue; }
          if (!decoder) begin();
          if (state === 'input') decoder.end();
          return succeed();
        }
        // Neither a reader nor a writer need ever leave the microtasks, and then no timer would fire and no signal could stop a bomb.
        const output = lane.free() ? step() : await later();
        if (running && output.length) return readableSide.enqueue(output); // in Node 22 the sink of a pipe runs in there, and may give the stream up
      }
    } catch (error) { fail(error); }
  }
  /** @param {unknown} [reason] */
  const aborted = (reason = new DOMException('The writable side was aborted', 'AbortError')) => fail(reason);

  const streams = {
    readable: new ReadableStream({
      start(controller) { readableSide = controller; },
      pull,
      cancel: (reason = new DOMException('The readable side was cancelled', 'AbortError')) => fail(reason),
    }, { highWaterMark: 0 }),
    writable: new WritableStream({
      start(controller) {
        writableSide = controller;
        // `abort` below waits for a write in progress, and that may wait for a
        // reader. A microtask later, because the stream is still busy here.
        controller.signal?.addEventListener('abort', () => queueMicrotask(() => aborted(controller.signal.reason)));
      },
      async write(given) {
        /** @type {Uint8Array<ArrayBuffer> | undefined} */
        let rest;
        try {
          // With a view of our own no code of the caller's runs later, when it could give the stream up in the middle of a step.
          const view = bytes(given), all = new Uint8Array(bufferOf(view), offsetOf(view), lengthOf(view));
          if (running) {
            writing = Object.assign(deferred(), { all, length: all.length });
            chunk = all;
            wake();
            rest = await writing.promise;
          } else rest = all.slice();
        } catch (error) {
          // From `fail`, which has told the others. At once, because Node's `pipeline` reports whichever error comes last.
          if (writing) { writing = undefined; throw error; }
          await null; // for a stack of our own, as in `pull`
          // Somebody may have given the stream up in that microtask, and then all shall hear of that, and not some of this.
          if (!writableSide.signal?.aborted) fail(error);
          await result.promise;
          throw error;
        }
        // If something follows, the stream is over and its result known, so errors are the writer's alone.
        if (rest?.length) await onTrailing?.(rest);
      },
      async close() { ended = true; wake(); await result.promise; },
      abort: aborted,
    }),
    result: result.promise,
  };
  if (refused) fail(refused);
  return streams;
}

// ---- checksums -------------------------------------------------------------------

/** @param {'crc32' | 'adler32'} kind @param {unknown} data @param {number} seed */
function sum(kind, data, seed) {
  const input = bytes(data), start = checked32('seed', seed), inflater = acquire();
  try { return checksum(inflater, kind, input, start); } finally { release(inflater); }
}
/** @param {Uint8Array | ArrayBuffer | ArrayBufferView} data */
export const crc32 = (data, seed = 0) => sum('crc32', data, seed);
/** @param {Uint8Array | ArrayBuffer | ArrayBufferView} data */
export const adler32 = (data, seed = 1) => sum('adler32', data, seed);

/**
 * crc32(A+B) from crc32(A), crc32(B) and the length of B. Appending a zero
 * byte to A is a linear map on its CRC (polynomials over GF(2), mod P), so
 * appending n of them is that map to the n-th power, by repeated squaring.
 * @param {number} a @param {number} b @param {number} lengthB
 */
export function crc32Combine(a, b, lengthB) {
  if (!(Number.isSafeInteger(lengthB) && lengthB >= 0)) throw new RangeError(`lengthB must be a whole number of bytes, got ${lengthB}`);
  a = checked32('crcA', a);
  b = checked32('crcB', b);
  for (let left = lengthB, power = X8; left > 0; left = Math.floor(left / 2)) {
    if (left % 2) a = multiply(a, power);
    power = multiply(power, power);
  }
  return (a ^ b) >>> 0;
}
// Polynomials mod P, in CRC-32's bit order: the highest bit is x^0.
const P = 0xedb88320, ONE = 0x80000000, X8 = 0x00800000;
/** @param {number} a @param {number} b */
function multiply(a, b) {
  let product = 0;
  for (let bit = ONE; bit; bit >>>= 1) {
    if (a & bit) product ^= b;
    b = b & 1 ? (b >>> 1) ^ P : b >>> 1;
  }
  return product >>> 0;
}
