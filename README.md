# zlibwasm

A streaming **inflate** library whose core is a single WebAssembly module written by hand in WAT (no compiler, no C, no Rust), with a small TypeScript wrapper.

- Formats: **zlib** (RFC 1950), **raw deflate** (RFC 1951), **gzip** (RFC 1952).
- Reports the **exact number of input bytes a stream consumed**, and hands back whatever follows it. `DecompressionStream` cannot do that.
- **Bounded steps**: every call does at most `budget` bytes of work and returns, so it never blocks an event loop (or a Durable Object) for long.
- **Fixed memory**: 196,608 bytes (3 wasm pages) per instance, `min = max`, no `memory.grow`, no imports. The step API allocates nothing in JavaScript.
- Output limit (decompression-bomb guard), exact-size enforcement, discard mode, optional CRC-32 of the consumed input.
- Exported **Adler-32** and **CRC-32**, plus `crc32Combine`.
- **One shipped binary: `build/inflate.simd.wasm`, 7,049 bytes.** It is the SIMD variant of the sources (fixed-width v128 only: 16-byte match copies, swizzle-replicated short-distance copies, vectorised Adler-32) after `wasm-opt -Oz`. The scalar variant (`build/inflate.wasm`) has the same exports and is kept as a test oracle; it is not the product.
- Runs unchanged in Node, browsers, Cloudflare Workers and Durable Objects.

Decompression only. Deflate (compression) is out of scope.

All numbers in this file were measured in this repository; the commands are given next to them. Full evidence, the correctness arguments and the caveats are in [`docs/REPORT.md`](docs/REPORT.md).

## Quick start

```ts
import { Inflater, Format, inflateSync } from './dist/index.mjs';
import wasm from './build/inflate.simd.wasm';          // Workers: a WebAssembly.Module
// Node: const wasm = new WebAssembly.Module(fs.readFileSync('build/inflate.simd.wasm'));

const inflater = new Inflater(wasm);                    // 196,608 bytes, reusable

// one-shot: bytes after the stream are not an error, `consumed` says where it ended
const { output, consumed } = inflateSync(inflater, bytes, Format.ZLIB, { offset: 12, maxOutput: 1 << 20 });
```

Build from source: `npm ci && npm run build` (needs the `wabt` and `binaryen` npm packages; the TypeScript is type-stripped by Node itself). The hand-written WAT is the source of truth; the build assembles it, runs `wasm-opt -Oz`, and checks that the shipped binary is byte-identical to the named twin used by the bounds sanitizer.

## API

### `new Inflater(module)`

One instance handles one stream at a time and is reusable for any number of streams.

| member | meaning |
|---|---|
| `init(format, options?)` | Start a stream. Buffered input is kept, so back-to-back streams need no re-feeding. |
| `push(src, off?, end?) → n` | Copy bytes into the input region (capacity 63,488). Returns how many were taken. |
| `step(budget?) → status` | Do at most `budget` bytes of work (default 65,536). See statuses below. |
| `mem`, `outPtr`, `outLen` | Output of the last step is `mem[outPtr, outPtr+outLen)`, at most 98,304 bytes, valid until the next `step`/`init`. |
| `output()` | The same range as a `subarray` view (allocates one small view object). |
| `inPos`, `inEnd`, `inAvail` | Unread input is `mem[inPos, inEnd)`. After `DONE`, `inPos` is the first byte after the stream. |
| `skip(n)` | Consume `n` unread input bytes without inflating them. |
| `totalIn`, `totalOut` | Bytes consumed / produced by this stream. After `DONE`, `totalIn` is the exact compressed length. |
| `check` | Adler-32 (zlib) or CRC-32 (gzip) of the output so far. |
| `crcIn` | CRC-32 of the consumed input (with `crcInput`). |
| `reset()` | Drop buffered input. |
| `run(data, format, options) → status` | Driver loop over a whole buffer with a `sink(mem, ptr, len)` callback. |
| `adler32(data, seed?)`, `crc32(data, seed?)` | Checksums of host data (not while a stream is in progress: they use the input region). |
| `initWith(format, flags, limit, skip)`, `startWith(format, flags, limit, skip, budget)` | Positional variants that allocate nothing; `startWith` is `init` plus the first `step` in one wasm call. Flags: `F_CRC_INPUT`, `F_DISCARD`, `F_EXACT`. |

`Format`: `ZLIB` 0, `RAW` 1, `GZIP` 2.

Options for `init`:

| option | effect |
|---|---|
| `maxOutput` | Error −15 as soon as the output would exceed this many bytes. No excess byte is ever handed out. |
| `expectedSize` | Same limit, and error −16 if the stream ends short of it. |
| `discard` | Decode and verify everything, report no output. For finding where a stream ends. |
| `crcInput` | Keep a CRC-32 of exactly the input bytes the stream consumed. |
| `skipInput` | Consume this many buffered bytes first as an opaque prefix (included in `crcIn`, not in `totalIn`). |

Statuses returned by `step`:

| value | name | meaning |
|---|---|---|
| 0 | `DONE` | Stream complete; trailer verified. |
| 1 | `NEED_INPUT` | The input region is empty and the stream is not finished. `push` more. |
| 2 | `AGAIN` | Budget or output room used up. Take the output and call again. |
| < 0 | error | Sticky until the next `init`. Codes and messages: `ERROR_MESSAGES`. |

A step loop:

```ts
inflater.reset();
inflater.init(Format.GZIP, { maxOutput: 256 * 1024 * 1024 });
let pos = 0;
for (;;) {
  const status = inflater.step(65536);
  if (inflater.outLen) consume(inflater.mem, inflater.outPtr, inflater.outLen);
  if (status === Status.AGAIN) continue;                    // or yield to the event loop here
  if (status === Status.NEED_INPUT) { pos += inflater.push(input, pos); continue; }
  if (status < 0) throw new InflateError(status);
  break;                                                    // DONE: inflater.totalIn is exact
}
```

### `inflateSync(inflater, data, format?, options?) → { output, consumed }`

Throws `InflateError` (`.code`) on corrupt input; code 1 means the data ended inside the stream.

### `createInflateStream(inflater, format?, options?) → { readable, writable, result }`

A WHATWG `TransformStream` pair. `result` resolves to `{ consumed, totalOut, leftover }` when the writable side closes: `consumed` is the exact compressed length and `leftover` holds every input byte written after the end of the stream. Each output chunk is a fresh copy (≤ 98,304 bytes).

### `new InflaterPool(module, maxIdle = 8)`

`acquire()`, `release(inflater)`, `use(fn)`. Instantiating takes about 86 µs (measured, includes building the static tables), so pooling matters only for very short streams.

### `crc32Combine(crcA, crcB, lengthB)`

CRC-32 of `A‖B` from the two parts.

### Raw wasm exports

`inflater.x` exposes them: `in_begin`, `in_wptr`, `in_commit`, `in_skip`, `in_reset`, `in_rptr`, `in_avail`, `inf_init`, `inf_step`, `inf_start`, `out_ptr`, `out_len`, `inf_total_in`, `inf_total_out`, `inf_check`, `inf_crc`, `adler32`, `crc32`, `usage_error`, the layout globals, and the 48-byte result block at `RES` that the wrapper reads instead of calling getters.

## Behaviour you can rely on

- **Exact end of stream.** After `DONE`, `totalIn` and `inPos` are exact for all three formats and any chunking.
- **gzip.** Header flags FTEXT, FHCRC (verified), FEXTRA, FNAME, FCOMMENT are handled; reserved flag bits are rejected; CRC-32 and ISIZE are verified. The inflater **stops at the end of the first member**. To read a multi-member file, call `init(Format.GZIP)` again: the remaining input is still buffered.
- **zlib.** CM, window size and FCHECK are validated; a preset dictionary (FDICT) is rejected with −2; Adler-32 is verified.
- **Same accept/reject decisions as zlib**, including its special cases (a single distance code of length 1, no distance codes, a literal/length code that is only end-of-block). For inputs that end early, three kinds of rejection are reported at a different point than zlib reports them; see REPORT.md §4.6.
- **Chunking invariance.** Status, consumed count and output are identical for any split of the input and any budgets.
- **No traps, no out-of-region access.** Fuzzed and checked with a per-access bounds sanitizer.
- **Budget.** A step consumes at most `budget` input bytes and produces at most `budget` output bytes.

## Memory

| | bytes |
|---|---|
| wasm linear memory per instance (fixed) | 196,608 |
| of which: input region | 63,488 |
| of which: window + output | 98,304 |
| of which: tables, CRC table, state | 34,816 |
| JS heap per instance (measured over 500 instances) | ≈ 7,360 |

One instance per concurrent stream. The module is compiled once and shared.

## Performance

MiB/s of inflated output, best of 5, Node v22.23.5 (zlib 1.3.1-e00f703), 2 vCPUs. `node bench/bench.mjs`. "wasm" is the shipped 7,049-byte binary.

| corpus (zlib level 6 unless noted) | wasm (shipped) | scalar oracle | Node native, 1 call | Node native, streaming | pako |
|---|---|---|---|---|---|
| Silesia, all 12 files (202 MiB) | 515 | 444 | 401 | 431 | 151 |
| Silesia, level 1 | 465 | 409 | 372 | 394 | 145 |
| Silesia, level 9 | 516 | 444 | 396 | 400 | 153 |
| Silesia, gzip | 419 | 406 | 355 | 396 | 158 |
| Silesia, raw deflate | 534 | 504 | 374 | 434 | 172 |
| silesia/dickens (text) | 442 | 381 | 351 | 349 | 130 |
| silesia/x-ray (barely compressible) | 244 | 230 | 283 | 240 | 95 |
| silesia/xml | 1,147 | 861 | 829 | 672 | 246 |
| zeros (length-258 runs) | 7,445 | 2,798 | 1,138 | 1,237 | 313 |
| random bytes (stored blocks) | 6,974 | 2,610 | 2,348 | 790 | 612 |
| Huffman-only (silesia/samba) | 238 | 191 | 321 | 238 | 100 |
| 20,000 small streams, MiB/s of **input** | 96 | 91 | 35 (ends given to it) | n/a | 11 |

wasm columns are discard mode; handing every output piece to JavaScript and copying it costs about 1 % on the whole corpus and more on highly compressible data, where copying dominates (zeros: 6,367 instead of 7,445). On the whole Silesia corpus the shipped binary was ahead of both native figures in this run; Node's streaming figure moves between runs (528 in an earlier run), so "about level with native zlib" is the fair summary. Literal-dominated data (Huffman-only, x-ray) is where native zlib is still ahead. All per-file rows: `bench/results.json`.

Checksums over 32 MiB: Adler-32 8,431 MiB/s (scalar oracle 2,547); CRC-32 1,735 MiB/s (slice-by-8; Node's native `zlib.crc32` 2,324).

## Tests

`npm test` (quick, about 3 minutes) or `npm run test:full` (about 30 minutes on 2 CPUs). The first run downloads the Silesia corpus from a GitHub mirror into `corpora/` (`npm run fetch-corpora`; set `CORPUS_DIR` to use another location). It runs the synthetic corpus against Python's zlib and Node's zlib, the chunking-invariance variants, the fuzzer with both references, the bounds sanitizer, and the API tests, for the shipped binary and the scalar oracle.

## Layout of this package

```
src/*.wat        the module, hand-written (00-head: layout; 10/11: checksums; 20: inflate)
build.mjs        concatenates the parts, substitutes named constants, assembles with wabt
ts/*.ts          wrapper (inflater.ts), TransformStream / pool / crc32Combine (extras.ts)
test/            corpus generator, differential + chunking tests, fuzzer, sanitizer, API tests
bench/           benchmark, ablation (before/after per optimisation), profile, counters
```

## License

MIT. See [LICENSE](LICENSE). Security reports: see [SECURITY.md](SECURITY.md). Full evidence: [docs/REPORT.md](docs/REPORT.md).
