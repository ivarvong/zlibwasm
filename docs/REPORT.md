# zlibwasm (developed as wat-inflate): a hand-written WebAssembly inflater, and the git layer used to test it

Everything below was produced by commands in this repository. Each table names its command. Where something was not achieved, it says so in §10.

## 1. What is here

```
lib/        the library: zlib / raw deflate / gzip inflate in hand-written WAT + TypeScript wrapper
            (no git concepts anywhere in it)  -> lib/README.md is the user-facing documentation
git/        git layer in TypeScript: pack scanner, delta applier, pkt-line / side-band reader and
            writers.  Uses lib/ only through its public API.
workerd/    capnp config + harness that runs both in real workerd, as a Worker and as a Durable Object
run-all.sh  one command for all correctness evidence (lib, then git)
```

Scope changed twice during the work, on instruction:

1. The first version was one WAT module containing inflate, the pack scanner, the delta applier, pkt-line and the writers. That version passed the git differential tests on all four packs (2,985,449 checks on git/git).
2. The WAT was then narrowed to inflate + checksums, and the git-specific parts were rewritten in TypeScript. The retired WAT parts were used once more as a differential reference for the TypeScript versions (100,000 random cases, all equal) and then deleted.
3. The inflater became a standalone library (`lib/`) with gzip support, and the git code moved to `git/`.

4. In the last round the shipped artefact became the SIMD module after `wasm-opt -Oz`; the scalar module is kept only as a test oracle. The git layer gained a mutation fuzzer against `git index-pack` and a checkpoint/resume test, and three further table-build optimisations were tried and not adopted (§7.3).

The numbers in this report are for the final state (4).

| artefact | size |
|---|---|
| **`lib/build/inflate.simd.wasm`: the product** (SIMD sources, `wasm-opt -Oz`, no name section) | **7,049 bytes** |
| `lib/build/inflate.simd.named.wasm` (same code with its name section; used by the sanitizer and for profiling) | 7,381 bytes |
| `lib/build/unopt/inflate.simd.wasm` (SIMD sources exactly as assembled) | 8,343 bytes |
| `lib/build/inflate.wasm` (scalar sources as assembled; test oracle, not shipped) | 8,259 bytes (6,959 after `-Oz`) |
| `lib/src/*.wat` | about 1,500 lines, of which `20-inflate.wat` is 1,030 |
| `lib/ts/*.ts` | 297 lines |
| `git/ts/*.ts` | 379 lines |

The WAT is written by hand and is the source of truth. The build (`lib/build.mjs`) concatenates the parts, substitutes named constants (`%NAME%`), enables `;;@S` / `;;@N` / `;;@I` lines for the SIMD / scalar / instrumented variants, and assembles with `wabt`; the expanded text is written next to each `.wasm`. The SIMD module is then passed through binaryen's `wasm-opt -Oz` (optimize level 2, shrink level 2). It is done twice, with and without the name section, and the build fails unless stripping the names from the first gives the second byte for byte. Every test in `run-all.sh` that says "inflate.simd" runs the 7,049-byte product; "inflate" is the scalar oracle. In this report "SIMD" means the product unless a row says "as assembled".

## 2. API reference

### 2.1 wasm module (both builds export the same names)

Coroutine style: the host fills the input region, calls a step with a budget, and reads a status.

| export | signature | meaning |
|---|---|---|
| `memory` | 3 pages, min = max | the only memory |
| `IN`, `IN_SIZE`, `WB`, `WLIMIT`, `OUTCAP`, `RES`, `MEM_SIZE`, `LROOT`, `DROOT` | i32 globals | layout constants |
| `in_begin` | `() → i32` | compact unread input to the start of `IN`, return free capacity |
| `in_wptr` / `in_commit` | `() → i32` / `(n) → i32` | where to write / commit `n` bytes (−60 if beyond the region) |
| `in_rptr`, `in_avail` | `() → i32` | unread input |
| `in_skip` | `(n) → i32` | consume `n` unread bytes without inflating |
| `in_reset` | `()` | drop buffered input |
| `inf_init` | `(format, flags, limit: f64, skip) → i32` | start a stream. format 0 zlib, 1 raw, 2 gzip. flags 1 CRC-32 of consumed input, 2 discard output, 4 output must be exactly `limit`. `limit < 0` = none. `skip` = prefix bytes to consume first (part of the input CRC) |
| `inf_step` | `(budget) → i32` | one bounded step |
| `inf_start` | `(format, flags, limit, skip, budget) → i32` | `inf_init` + first `inf_step` |
| `out_ptr`, `out_len` | `() → i32` | output of the last step |
| `inf_total_in`, `inf_total_out` | `() → f64` | exact totals |
| `inf_check`, `inf_crc` | `() → i32` | Adler-32/CRC-32 of the output; CRC-32 of the consumed input |
| `adler32`, `crc32` | `(seed, ptr, len) → i32` | checksum of a range of the memory (range-checked) |
| `usage_error` | `() → i32` | 1 if an API misuse was rejected since the last call |
| `stat`, `stat_reset` | instrumented builds only | counters (§9) |

Statuses: `0` done, `1` need input, `2` again (budget or output room used up). Errors are negative and sticky until the next `inf_init`:

| code | meaning | code | meaning |
|---|---|---|---|
| −1 | zlib header (method, window, FCHECK) | −11 | invalid literal/length code |
| −2 | preset dictionary (FDICT) | −12 | invalid distance code |
| −3 | block type 3 | −13 | distance too far back |
| −4 | stored LEN/NLEN mismatch | −14 | Adler-32 / CRC-32 mismatch |
| −5 | HLIT > 286 or HDIST > 30 | −15 | output would exceed the limit |
| −6 | code-length code not complete | −16 | stream ended short of the exact size |
| −7 | bad repeat in code lengths | −17 | gzip header (magic, method, reserved flags) |
| −8 | no end-of-block code | −18 | gzip header CRC |
| −9 | literal/length set over-subscribed or incomplete | −19 | gzip ISIZE |
| −10 | distance set over-subscribed or incomplete | −60 | API misuse |

After every state-changing export the module writes a result block at `RES` (12 × u32: in_pos, in_end, out_ptr, out_len, total_in lo/hi, total_out lo/hi, crc_in, check, status). The wrapper reads it through one `Uint32Array`, so a typical small stream costs one wasm call.

### 2.2 TypeScript, library (`lib/ts`)

`Inflater` (step API: `init`, `push`, `step`, `outPtr`/`outLen`/`mem`, `inPos`/`inEnd`, `skip`, `totalIn`, `totalOut`, `check`, `crcIn`, `reset`, `run`, `initWith`, `startWith`, `adler32`, `crc32`), `inflateSync`, `createInflateStream` (WHATWG TransformStream with `{consumed, totalOut, leftover}`), `InflaterPool`, `crc32Combine`, `InflateError`. Documented in `lib/README.md`.

### 2.3 TypeScript, git layer (`git/ts`)

| item | summary |
|---|---|
| `PackScanner(inflater, opts)` | `push(chunk)` in any chunking. Parses the 12-byte header (`PACK`, version 2 or 3, count), then per entry: type (1–4, 6, 7; 0 and 5 rejected), size varint, OFS_DELTA offset varint (+1 bias, must point at or after offset 12 and before the entry), REF_DELTA base id (20 or 32 bytes). Reports `entryOffset`, `headerLength`, `type`, `size`, `baseOffset`/`baseId`, `compressedLength`, `crc` (CRC-32 of header + compressed bytes, as in `.idx` v2). Callbacks `onHeader`, `onData`, `onEntry`. Stops before the trailer; `offset` is where it starts, `leftover()` returns buffered trailer bytes. `checkpoint()` is non-null whenever the scanner is between entries; `resume(offset, remaining)` on a fresh scanner (any instance) continues from there, re-reading the pack from `offset`. The whole state at an entry boundary is two numbers. |
| `DeltaApplier` | Streaming: delta bytes in chunks, base through a `readBase(offset, length, dst, at)` callback (so the base need not be in memory), target through a sink from a fixed buffer. Source/target varints validated, copy size 0 = 0x10000, opcode 0 rejected, copies checked against the base, every instruction checked against the remaining target, trailing bytes rejected. `push(…, budget)` bounds the work of one call. |
| `PktLineReader` | Incremental. Accepts lower- and upper-case hex digits, as git's `packet_length()` does. `0000` flush, `0001` delim, `0002` response-end, `0003` rejected, `0004` is an empty data packet, total length above 65520 rejected. Optional side-band (band 1/2/3; missing or other band rejected). `rawAfterFlushes: n` ends pkt framing after the n-th flush (receive-pack: the raw pack follows) and `push` returns the index of the first raw byte. |
| `writePktHeader`, `writePktSpecial`, `writeEntryHeader`, `writeOfsDelta` | Writers. |

## 3. Memory

### 3.1 Layout (`lib/src/00-head.wat`; every offset is a named constant)

One linear memory, 3 pages = 196,608 bytes, `min = max`. `wasm-objdump -d` shows 0 `memory.grow` and 0 `memory.size` instructions, and the module has 0 imports (`lib/run-all.sh` checks this on every run).

| region | offset | size | contents |
|---|---|---|---|
| null guard | 0x00000 | 64 | never addressed |
| `RES` | 0x00040 | 64 | result block (48 used) |
| unused | 0x00080 | 32 | |
| `OFFS` | 0x000A0 | 32 | 16 × u16 scratch for code construction |
| `ORDER` | 0x000C0 | 19 (64 reserved) | code-length-code permutation (data segment) |
| `LSYMTAB` | 0x00100 | 1,152 | 288 literal/length symbol entries |
| `DSYMTAB` | 0x00580 | 128 | 32 distance symbol entries |
| `LENS` | 0x00600 | 320 | code lengths of the current dynamic block |
| `CLENS` | 0x00740 | 19 (32 reserved) | code-length-code lengths |
| unused | 0x00760 | 160 | |
| `CRCTAB` | 0x00800 | 8,192 | slice-by-8 CRC-32 tables |
| `FIXED` table set | 0x02800 | 11,264 | counts, sorted symbols, masks, fast tables for the fixed code |
| `DYN` table set | 0x05400 | 11,264 | same, for the current dynamic block |
| `CLFAST`, `CLCNT`, `CLSYM`, `CLSYMTAB`, `CLMASK` | 0x08000 | 708 | code-length code |
| `PERM`, `STEP` | 0x08300 | 272 | SIMD short-distance copy tables |
| unused | 0x08410 | 1,008 | |
| `IN` | 0x08800 | 63,488 | input region |
| `WB` | 0x18000 | 98,304 | 32 KiB window + 64 KiB output room; ends at the end of memory |

The window is linear, not circular: bytes are decoded at `wp`, and when fewer than 1,024 bytes of room remain the last 32,768 bytes are moved to the start (`memory.copy`). Output is read by the host directly from `WB`; the module never copies it.

### 3.2 Per concurrent stream

| | bytes | how measured |
|---|---|---|
| wasm memory | 196,608 | fixed by the module |
| JS heap per instance | ≈ 7,360 | `node --expose-gc lib/bench/stats.mjs`, 500 instances |
| instantiation | ≈ 86 µs | same (includes the start function that builds the CRC and fixed Huffman tables) |
| git scanner state on top | a few numbers + a 32-byte id buffer | |

**One instance per concurrent stream, not one instance with N slots.** Reasons: state lives in wasm globals and at constant addresses, so the hot loop needs no slot indirection; streams cannot corrupt one another; the module is compiled once and an instance costs 86 µs and 196,608 bytes; and an `InflaterPool` reuses instances. A 128 MB isolate fits several hundred of them.

### 3.3 JavaScript-side allocation in steady state

`node --expose-gc lib/bench/stats.mjs`, 10.1 GiB inflated through the step API in each run:

| loop | heapUsed growth before GC | after GC |
|---|---|---|
| stream-out, one `subarray` view per output piece | +901,072 bytes | −3,592 |
| discard, no views | +31,832 bytes | +21,392 |

The step API itself allocates nothing (results are read from the result block through one long-lived `Uint32Array`; `mem` is one `Uint8Array` that never detaches because the memory never grows). `push` creates one short-lived `subarray` view only when it takes part of a chunk.

## 4. Correctness evidence

One command: `./run-all.sh` (full, about an hour on 2 CPUs) or `./run-all.sh quick`. Results of the last full run, which was made on the final binaries. (In that run the synthetic-corpus test failed on one new hand-made case, `repeat16_overflow_by_one`: its bit stream was mis-counted and already held all 258 lengths, so zlib-ng reports "invalid literal/lengths set" for it and the module correctly returned −9, not the −7 the test expected. The case was fixed in `gen_corpus.py`, zlib-ng now reports "invalid bit length repeat" for it, and the synthetic test was re-run in full on both builds; its rows below are from that re-run. No binary changed.)

| test | build | result |
|---|---|---|
| static: fixed memory, no `memory.grow`, no imports | inflate | PASS |
| static: fixed memory, no `memory.grow`, no imports | inflate.simd | PASS |
| synthetic corpus vs Python zlib + Node zlib, all chunkings | inflate | PASS: 599,903 checks, 0 failed; 13,959 cases, 358,220 executions, 5.86 GiB inflated |
| synthetic corpus vs Python zlib + Node zlib, all chunkings | inflate.simd | PASS: 599,903 checks, 0 failed; 13,959 cases, 358,220 executions, 5.86 GiB inflated |
| fuzz, scalar + SIMD, vs Node zlib | both | PASS: 2,400,000 inputs, 11,056,122 executions, 0 failures |
| fuzz log re-checked by Python zlib-ng | both | PASS: 2,400,000 inputs (zlib 1,035,056, raw 1,073,894, gzip 291,050), 0 mismatches |
| bounds sanitizer, fuzz | both | PASS: 40,000 inputs, 185,159 executions, 642,181,409 memory accesses checked, 0 violations |
| bounds sanitizer, large structured streams + negative control | both | PASS: 648 runs, 249,146,924 accesses checked |
| TypeScript API | inflate | PASS: 109 checks |
| TypeScript API | inflate.simd | PASS: 109 checks |
| git packs vs `git verify-pack` / `.idx` / object ids | both | PASS: 7,314,876 checks over 5 pack runs per build |
| checkpoint / resume at every entry boundary | both | PASS: 921,637 checks |
| mutated packs vs `git index-pack` | both | PASS: 24,000 packs, 0 mismatches |
| git TypeScript components vs references | n/a | PASS: 100,000 checks, 0 failed |

### 4.1 Differential tests against git (git layer + library)

`git/test/pack.mjs`: the pack is fed from the file in fixed-size reads. For every entry the scanner's offset, header length + compressed length, inflated size, type and CRC-32 are compared with `git verify-pack -v` and the `.idx`; non-delta objects are hashed (Node crypto) while streaming and compared with the id in the `.idx`; every delta is then resolved with the TypeScript delta applier (fed straight from wasm memory) and the resulting object id and type are compared too. The trailer offset and the pack checksum are checked.

| pack | build | read size | objects | deltas resolved (REF_DELTA) | max chain depth | checks | failed |
|---|---|---|---|---|---|---|---|
| express (sha1), 10.3 MB | inflate | 65,536 | 33,777 | 19,248 (0) | 29 | 236,444 | 0 |
| express (sha1), 10.3 MB | inflate.simd | 65,536 | 33,777 | 19,248 (0) | 29 | 236,444 | 0 |
| express, scan only | inflate | 7 | 33,777 | 0 (0) | 29 | 197,948 | 0 |
| express, scan only | inflate.simd | 7 | 33,777 | 0 (0) | 29 | 197,948 | 0 |
| express repacked with REF_DELTA | inflate | 1,000 | 33,777 | 19,248 (19,248) | 29 | 236,444 | 0 |
| express repacked with REF_DELTA | inflate.simd | 1,000 | 33,777 | 19,248 (19,248) | 29 | 236,444 | 0 |
| SHA-256 repository | inflate | 1 | 164 | 80 (80) | 3 | 1,153 | 0 |
| SHA-256 repository | inflate.simd | 1 | 164 | 80 (80) | 3 | 1,153 | 0 |
| git/git, 330 MB | inflate | 65,536 | 426,492 | 323,248 (0) | 50 | 2,985,449 | 0 |
| git/git, 330 MB | inflate.simd | 65,536 | 426,492 | 323,248 (0) | 50 | 2,985,449 | 0 |

The express pack is also scanned in 7-byte reads, the REF_DELTA pack in 1,000-byte reads and the SHA-256 pack in 1-byte reads, with identical results.

**Checkpoint / resume at every entry boundary** (`git/test/resume.mjs`). A reference scan records every entry. Then, for every entry, a fresh `PackScanner` on another `Inflater` instance is resumed with only `{offset, remaining}` and given exactly that entry's bytes: it must report the same entry (offset, header length, type, size, base, compressed length, CRC-32), and its own checkpoint must be the next boundary. A relay then scans the whole pack as a chain of invocations, each handling a random number of entries (1–2,000) in random chunk sizes, finishing the entry it is in, and handing `{offset, remaining}` to a fresh scanner on the other instance with unparsed input still buffered; the concatenated records must equal the reference. Finally every 997th boundary is resumed and followed for 300 entries in random chunk sizes.

| pack | build | entries, each resumed in isolation | relay hops | checks | failed |
|---|---|---|---|---|---|
| /tmp/ex | inflate | 33,777 | 31 | 33,813 | 0 |
| /tmp/ex | inflate.simd | 33,777 | 31 | 33,813 | 0 |
| /tmp/corpus/gitgit | inflate | 426,492 | 367 | 426,922 | 0 |
| /tmp/corpus/gitgit | inflate.simd | 426,492 | 367 | 426,922 | 0 |
| /tmp/corpus/s256.git | inflate.simd | 164 | 1 | 167 | 0 |

**Mutation fuzzing against `git index-pack`** (`git/test/fuzz_pack.mjs`). Small packs are generated (all four object types, OFS_DELTA and REF_DELTA chains, REF bases that come later in the pack, zlib levels 0–9, pack versions 2 and 3). One case in seven is left valid; the rest are mutated at the pack level (bit flips and random bytes biased towards entry headers, truncation, insertion, deletion, object count, pack header, type nibble, junk after the trailer, a duplicated entry; the trailer checksum is recomputed in seven cases of eight so that git gets past it) or at the delta level (in a third of the packs one delta's instruction stream is corrupted before compression, so the zlib layer is valid and `DeltaApplier` has to reject: bit flip, truncation, extra bytes, size varints, opcode 0, an inserted copy instruction). Each case goes to `git index-pack -o` and to `PackScanner` + `DeltaApplier` (random chunk sizes and budgets). Required: the same accept/reject decision, and when git accepts, the same index: offset, CRC-32 and object id of every entry.

| | count |
|---|---|
| packs | 24,000 (3 seeds on the product, 1 on the scalar oracle) |
| accepted by git | 6,517 |
| rejected by git | 17,483 |
| index entries compared (offset, CRC-32, object id) | 34,994 |
| accept/reject or index mismatches | 0 |

Reasons for rejection on our side: scan:zlib 8,431, junk 1,926, delta:trailing 964, scan:type 914, unresolved 763, truncated 746, scan:magic 702, scan:version 693, delta:truncated 641, scan:ofs 374, delta:range 354, delta:src-size 346, checksum 280, delta:overrun 154, duplicate-base (git resolver policy) 144, scan:too-big 27, delta:op0 20, scan:size-overflow 4.

One rule of git's had to be mirrored in the harness to compare the rest: `index-pack` refuses a pack in which a REF_DELTA's base id is carried by two entries ("REF_DELTA … already resolved (duplicate base …?)"). That is a policy of git's delta resolver, not of pack parsing or delta application; the first fuzz run found it (2 of 600 cases). `PackScanner` and `DeltaApplier` accept such packs; a caller that wants git's behaviour has to check for it.

### 4.2 Synthetic corpus (library)

`lib/test/gen_corpus.py` builds 13,959 cases with Python's zlib (zlib-ng 1.3.1) and stores the reference result of each: 14 inputs (empty, 1 byte, 2 bytes, source text, 1 MiB of zeros, a repeated 3-byte pattern, 200 kB random, three copies of a 32 KiB random block so that matches are at distance 32,768, 258-byte runs, mixed, 4-symbol alphabet, a skewed distribution with long codes) × levels 0–9 × strategies default / filtered / Huffman-only / RLE / fixed × memLevel and windowBits variations (the full 3 × 7 product on the small and text inputs) × zlib and raw; gzip at three levels; 80 multi-block streams with sync, full, partial and block flushes; three 8 MiB streams; and hand-assembled streams: stored blocks of length 0 and 65,535, a stored block at every bit offset, block type 3, fixed-code symbols 286/287 and distance symbols 30/31, distances exactly at and one past the limit, a single distance code, the unused half of a single distance code, no distance codes with and without a match, over-subscribed and incomplete sets of every kind, a literal/length code that is only end-of-block, 15-bit codes, HLIT/HDIST out of range, empty / incomplete / over-subscribed code-length codes, repeats with no previous length, repeats (symbols 16, 17 and 18) that overflow the length array by many and by exactly one, repeats that fill it exactly, every zlib header error, gzip members with every optional field, a 65,535-byte FEXTRA, bad header CRC, bad CRC, bad ISIZE, bad magic, reserved flags, two concatenated members, and every truncation of a zlib, a raw and a gzip stream. Valid streams have 13 garbage bytes appended so that the consumed count is tested.

`lib/test/inflate.mjs` runs every case in these chunkings and requires identical status, consumed count and output in all of them, and agreement with the reference:

- whole buffer
- 1-byte input chunks
- random input chunks (1–300) with random budgets (1–400)
- random input chunks and budgets up to 70,000
- budget 1 (one byte of work per call)
- 1-byte input chunks with budget 1

The last two are run on every case up to 400 kB of output and on every eighth larger case. On those same cases it also checks: exact size + discard + input CRC (the CRC must equal `zlib.crc32` of exactly the consumed bytes), limit equal to the size, limit one above, exact size one above (must be −16), limits one below and at a random point with and without the exact flag (must be −15 with no byte beyond the limit handed out), and the one-shot helper. Node's zlib is run on every zlib and raw case as a second reference.

| | scalar | SIMD |
|---|---|---|
| cases | 13,959 | 13,959 |
| reference accepts | 13,359 | 13,359 |
| reference: truncated | 548 | 548 |
| reference: error | 52 | 52 |
| kernel executions | 358,220 | 358,220 |
| GiB inflated | 5.86 | 5.86 |
| checks passed / failed | 599,903 / 0 | 599,903 / 0 |
| Node zlib vs Python zlib disagreements | 0 | 0 |
| reject-kind differences (truncated vs error) | 0 | 0 |
| distinct error codes exercised (of 19; −15 and −16 separately) | 17 | 17 |

Error codes seen in the corpus run: -1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11, -12, -13, -14, -17, -18, -19. Codes −15 and −16 are exercised by the limit variants (they are not counted in that list because the list covers only the reference-rejected cases). Code −7 is now hit by the hand-made repeat cases, and the test requires exactly −7 for them.

### 4.3 Fuzzing (library)

`lib/test/fuzz.mjs`. Seeds: 2,683 valid streams (slices of every Silesia file and synthetic inputs at 5 levels × 5 strategies with random memLevel/windowBits, multi-block streams, gzip members with random optional fields, and the hand-assembled edge cases). Mutations: bit flips, random bytes, interesting bytes, truncation, insertion, deletion, splicing two seeds, re-wrapping in another format, trailing garbage; 6 % of cases are random bytes.

Every case is executed on the scalar module (whole buffer; random chunks 1–40 with budgets 1–300; for inputs up to 600 bytes also 1-byte chunks with budget 1, alternating between the two modules) and on the SIMD module (whole buffer; random chunks 1–600 with budgets 1–2,000). All executions must agree with one another exactly: status code, consumed count, every output byte. They must agree with Node's zlib on accept/reject, output and consumed count (zlib and raw cases), and every case is logged and re-checked by Python's zlib-ng (`fuzz_check.py`; this is the only reference for gzip, because Node's gunzip continues into following members). For a quarter of the accepted cases the exact size is then required (must succeed) and a limit one byte lower is set (must be −15 with no excess output).

Checked on every execution: no wasm trap (any exception fails the run), the budget is respected, every `AGAIN` made progress, `NEED_INPUT` is returned only with an empty input region. Every 1,024 cases the read-only parts of the memory (null guard, static tables, CRC table, fixed tables, unused gaps) are compared with a snapshot taken at instantiation.

| | count |
|---|---|
| inputs | 2,400,000 |
| kernel executions (scalar + SIMD, all chunkings, limit variants) | 11,056,122 |
| accepted by Node zlib (zlib + raw inputs) | 526,723 |
| truncated | 344,852 |
| rejected | 1,237,375 |
| gzip inputs (Python-only reference) | 291,050 |
| Python zlib-ng: accepted / truncated / rejected | 545,252 / 405,638 / 1,449,110 |
| disagreements between kernel executions | 0 |
| accept/reject, output or consumed-count mismatches vs Node zlib | 0 |
| mismatches vs Python zlib-ng | 0 |
| traps, budget violations, no-progress steps, read-only memory changes | 0 |

Plus 185,159 executions under the bounds sanitizer (§4.4). Total across the fuzz runs: 11,241,281 executions.

### 4.4 Bounds sanitizer (library)

`lib/test/sanitizer.mjs` rewrites the built `.wasm` with binaryen so that every load, store, `memory.copy` and `memory.fill` (110 sites in the product) first calls an imported checker with the address, size, kind and function. The checker enforces a per-function region policy taken from the layout constants (for example `$inflate` may write only `WB`, `LENS` and `CLENS`; `$build` may write only count, symbol, mask and fast-table regions) and one dynamic rule: input is never read at or beyond the committed end of the input region. The sanitized binaries are the scalar oracle and `inflate.simd.named.wasm`, whose code is byte-identical to the product. Because `wasm-opt` inlines some functions, a function is also allowed what its inlined callees are allowed (computed from the static call graph and the functions actually present); and because it folds constant addresses into offset immediates, the checker receives pointer and offset. A negative control removes `WB` from `$inflate`'s write policy and confirms that the first literal is flagged.

| run | executions | memory accesses checked | violations |
|---|---|---|---|
| fuzz inputs (all formats, all chunkings, both builds) | 185,159 | 642,181,409 | 0 |
| large streams: 9 inputs × 4 levels × 3 formats × 3 chunkings × 2 builds (slides, stored blocks, distance 32,768, long runs) | 648 | 249,146,924 | 0 |
| negative control | 1 | | 1 (expected) |

### 4.5 API tests and git components

- `lib/test/api.mjs`: 109 checks per build. One-shot helper in all formats with prefix and trailing bytes, limits, gzip multi-member through `consumed` and through buffered input, the step contract, input CRC with a skipped prefix, sticky errors, reuse after an error, discard mode still verifying the checksum, checksums against naive references including the worst case for the Adler-32 bound, `crc32Combine`, the TransformStream wrapper (consumed and leftover with 1 MiB, 4,096 and 13-byte writes; truncated and corrupt input), the pool.
- `git/test/ts_components.mjs`: 20,000 random cases per component against small whole-buffer reference implementations written in the test (a transcription of git's `patch-delta.c`, a regex-based pkt-line parser, independent varint decoders), with valid, bit-flipped, truncated and extended inputs, in random chunkings and in 1-byte chunks. Result: 100,000 checks passed, 0 failed.

### 4.6 Divergences from the references

Accept/reject and output never differed from either zlib in any test. What differs is *when* a rejection is reported for an input that ends early ("need more input" versus an error); the fuzzer and the Python checker count these. Both sides reject in every such case.

1. **Empty code-length code.** If all 19 code-length-code lengths are zero, zlib builds a table of invalid entries and fails later ("missing end-of-block") after reading HLIT + HDIST more bits. This module rejects at once (−6). If the input ends in between, zlib still asks for input.
2. **FDICT.** zlib returns `Z_NEED_DICT` after reading the 4-byte dictionary id; this module rejects at the flag (−2).
3. **gzip magic.** zlib checks the two magic bytes as soon as it has them; this module reads the first four header bytes (magic, method, flags) before checking, so a 2- or 3-byte input with a wrong magic is "need more input" here and an error in zlib.

Counts in the last full run: against Node's zlib (zlib and raw inputs only), 320 of 2,108,950 inputs (12 × code -2, 308 × code -6; −6 is class 1, −2 is class 2). Against Python's zlib-ng, 1,142 of 2,400,000: 805 × "gzip: python error, kernel 1"; 162 × "raw: python truncated, kernel -6"; 146 × "zlib: python truncated, kernel -6"; 17 × "gzip: python truncated, kernel -6"; 12 × "zlib: python truncated, kernel -2". Every "kernel -6" row is class 1 (in any format), "kernel -2" is class 2, and "gzip: python error, kernel 1" is class 3; no other class appeared.

Deliberate additions with no zlib counterpart: the output limit (−15) and the exact size (−16).

In the git layer: `PktLineReader` rejects a total length above 65,520 (the protocol limit); git's own reader would accept up to 65,523 because of how its buffer check is written. Entry sizes and delta sizes above 2^53 are rejected as overflow (git accepts up to the width of `unsigned long`). An OFS_DELTA base below offset 12 is rejected (git only requires it to be above 0; such a pack fails in git anyway because no object starts there). git's duplicate-base rule is not implemented (§4.1).

## 5. Termination and progress

Per call of `inf_step(budget)`, with `budget` clamped to [1, 2^28]:

- The input end used by the call is `min(in_end, in_pos + budget)` and the output end is `min(wp + budget, WLIMIT)`. The fast loop and the careful path both stop at these ends. So a call consumes at most `budget` input bytes and produces at most `min(budget, 98,304)` output bytes. The test harness asserts this on every call of every test.
- Work is O(input consumed + output produced) plus a constant: every loop in `$inflate` either consumes at least one input bit or one input byte per iteration (bit pulls, header fields, code-length symbols, gzip header bytes), or produces at least one output byte (literals, matches, stored copies), or is a table build. A table build is at most 19 + 286 + 30 symbols and 2^10 + 2^8 + 2^7 table entries, and each one is preceded by at least 17 header bits of input. An empty fixed block costs 10 bits of input and no build. The slide is one 32 KiB `memory.copy` per call at most. Adler-32 / CRC-32 run once over the bytes produced / consumed by the call.
- Progress: if a call returns `AGAIN`, it consumed at least one input byte or produced at least one output byte. Proof sketch: `AGAIN` is returned either because the budget-limited input end was reached (then `budget ≥ 1` bytes were consumed), or because output room ran out (then either `budget ≥ 1` bytes were produced, or the window was full at entry, which cannot happen: a full window is slid at entry, leaving 65,536 bytes of room). If a call returns `NEED_INPUT`, the input region is empty, so the host can always add at least one byte, and every state consumes input when it has some. Hence repeated calls with input available always advance, and the total work to finish a stream is bounded by its compressed plus uncompressed size.
- The fast loop is re-entered from `ST_LEN` only when its guards hold; when they do, at least one symbol is decoded. When they do not, the careful path runs, and it consumes or produces a byte or reports why it cannot.

In the git layer, `PackScanner.push` does at most one header parse (≤ 40 bytes) and one inflate step per loop iteration, and returns when the chunk is used up; `DeltaApplier.push` takes a budget; `PktLineReader.push` is linear in the chunk with no copying.

## 6. Correctness arguments for the tricky invariants

The same arguments are written as comments at the relevant places in `lib/src/*.wat`.

**Bit buffer and refill.** `bb` is 64 bits, LSB first, with `bc` valid bits; bits at positions ≥ `bc` are zero outside the fast loop (I3). Refill, when at least 8 unread input bytes exist: `bb |= load64(ip) << bc; ip += (63 − bc) >> 3; bc |= 56`. For `bc` in [0, 63] this makes `(63 − bc) >> 3` whole bytes valid and leaves `bc` in [56, 63]; the bits of the loaded word above the new `bc` are bits of bytes not yet counted, and the next refill ORs the same bytes into the same positions, so they are harmless inside the fast loop and are masked off when leaving it and in the generic refill. One fast-loop iteration needs at most 15 + 5 + 15 + 13 = 48 ≤ 56 bits. Literals are chained without a refill only while `bc ≥ 48`. With fewer than 8 unread bytes, bytes are pulled one at a time.

**Exact end of stream.** The refill may buffer whole bytes the stream does not need. When a step returns for any reason other than "need input", `bc >> 3` whole bytes are un-read (`ip` moves back, `bc &= 7`). These are bytes read by this call: a previous call left fewer than 8 bits (it handed back), or it stopped for input, in which case every bit it left was part of an item needing more than all of them, and that item has completed and consumed them first (bits are consumed oldest first). The count is clamped to the bytes read by this call regardless, so `ip` cannot move below its position at entry. At end of stream the block ends, `bc & 7` bits are dropped, the trailer (if any) is read, and the hand-back leaves `ip` at the first byte after the stream. A stored block needs an empty bit buffer because its bytes are copied straight from the input: after LEN/NLEN the remaining whole bytes are handed back by the same rule. Tested: consumed counts equal Python's `len(data) − len(unused_data)` for every valid case in every chunking, in all three formats.

**Careful-path decode with few bits.** The table is indexed with the available bits zero-padded. An entry is used only if its code length is ≤ the number of real bits; then the real bits alone determine the code (prefix property). Otherwise one more byte is requested. A wrong zero-padded guess can only occur when the true code is longer than the available bits, in which case more input is needed anyway, so this never reads a byte the stream does not need and never decides differently from a run with more bits.

**Huffman table construction.** Kraft check exactly as zlib: `left = 1`; per length `left = 2·left − count[len]`; negative means over-subscribed (reject). `left > 0` at the end means incomplete; allowed only if there are no codes at all or exactly one code and it has length 1 (zlib's rule), and never for the code-length code. A literal/length set with no end-of-block code is rejected first. The fast table has `2^r` entries, `r = min(root, longest code)`; it is built by doubling (the lower half is copied onto the upper half before each length), so a code of length `len` needs one store at its bit-reversed value, and slots not covered by a short code stay 0, which sends the decoder to the canonical bit-by-bit path (counts and sorted symbols, as in puff). For an allowed incomplete code the seed entry is "invalid, 1 bit", so the unused half decodes to an error. Stores are in range because a non-over-subscribed code of length `len` has a value below `2^len`. Symbols 286/287 and distance symbols 30/31 map to "invalid" entries.

**Window and distance check.** `WB ≤ wp ≤ WLIMIT`. Until the first slide `wp − WB` equals the bytes produced; after a slide `wp − WB ≥ 32,768`. A distance is at most 32,768, so the single test `dist > wp − WB → error` is exactly zlib's "distance too far back", and when it passes, the source `wp − dist ≥ WB`. A slide happens only at the start of a step when less than 1,024 bytes of room remain, which implies `wp − WB > 32,768`, so the 32,768 bytes copied are inside `WB`. A pending match survives a slide because `wp − dist` is still ≥ `WB`.

**Fast-loop bounds.** Guards per iteration: `ip ≤ in_end − 8` before the 8-byte load, `wp ≤ out_end − 296` before decoding. One iteration writes at most 16 chained literals + 258 match bytes + 15 bytes of chunk overshoot = 289 < 296, so every store ends below `out_end ≤ WLIMIT` and no slack beyond the region is needed. The 16-byte SIMD copy for `dist ≥ 16` reads `src + 16 ≤ wp`, only finished bytes. For `dist < 16` one 16-byte load at `src` (inside `WB`, since `src ≥ WB` and `src + 16 ≤ wp + 15 < out_end`) is permuted with `i8x16.swizzle` and `PERM[dist][i] = i mod dist`, which selects only the `dist` finished bytes; stores advance by `STEP[dist]`, a multiple of `dist`, which keeps the pattern in phase.

**Limit.** The fast loop is bounded by the physical output end, not by the limit, so that small streams can use it. On leaving the loop, `wp` beyond the limit is an error (−15) that takes priority over any other error found later in the stream, and `wp` is clamped so no excess byte is reported. The careful path checks room before it consumes the bits of a literal. Both paths therefore report −15 for the same streams; the chunking tests confirm it.

**Adler-32.** `s1, s2 < 65,521` at the start of a block of at most NMAX = 5,552 bytes, the largest n with `255·n·(n+1)/2 + (n+1)·65,520 ≤ 2^32 − 1`, so the sums cannot wrap before the deferred modulo. The SIMD version computes, per block, `s1 += Σb` and `s2 += k·s1 + 16·Σ(bytes before each 16-byte group) + Σ(16 − i)·b[i]` with `i32x4` accumulators and `i32x4.dot_i16x8_s` on zero-extended bytes (operands ≤ 255 and ≤ 16, so no i16 overflow); every partial sum is at most the exact block value, which the NMAX bound keeps below 2^32. Tested against a naive implementation, including runs of 0xFF at lengths around 16, 5,552 and 11,104.

**CRC-32.** Slice-by-8 tables are generated by the start function from the polynomial 0xEDB88320; every table index is `(x & 255) << 2` plus a constant. Tested against `zlib.crc32`, and through every pack entry CRC.

**Varint guards (git layer, TypeScript numbers).** Entry size: a continuation byte is accepted only while the shift is ≤ 46, so the value stays below 2^53. OFS_DELTA: a continuation is refused once the value is ≥ the entry offset (the value only grows and must end ≤ offset − 12), which also bounds the arithmetic. Delta header varints: shift ≤ 46. Copy offset + size ≤ 2^32 + 2^24, exact in a double.

## 7. Efficiency

Machine: 2 vCPUs, Node v22.23.5 (V8 12.4.254.21), zlib 1.3.1-e00f703 (Node's bundled native zlib), pako 3.0.3, wabt 1.0.39, binaryen 132.0.0, workerd 1.20261214.1. Timings are best-of-N and vary by a few percent between runs on this shared machine.

### 7.1 Long streams: `node lib/bench/bench.mjs --json=lib/bench/results.json`

MiB/s of inflated output, best of 5. "stream-out" copies every output piece into a JS buffer; "discard" reports none. Node "1 call" is one `inflateSync` over the whole stream (megabytes per call, so call overhead is amortised); "streaming" is `createInflate` fed 64 KiB writes.

| corpus | plain MiB | ratio | scalar out | scalar discard | SIMD out | SIMD discard | Node 1 call | Node streaming | pako 1 call | pako streaming |
|---|---|---|---|---|---|---|---|---|---|---|
| silesia/dickens zlib -6 | 9.7 | 2.65 | 373 | 381 | 432 | 442 | 351 | 349 | 130 | 135 |
| silesia/mozilla zlib -6 | 48.8 | 2.64 | 386 | 388 | 436 | 443 | 412 | 367 | 144 | 150 |
| silesia/mr zlib -6 | 9.5 | 2.76 | 407 | 414 | 458 | 466 | 434 | 389 | 147 | 151 |
| silesia/nci zlib -6 | 32 | 10.7 | 1,040 | 1,068 | 1,402 | 1,448 | 919 | 719 | 260 | 299 |
| silesia/ooffice zlib -6 | 5.9 | 1.94 | 283 | 285 | 306 | 312 | 314 | 280 | 113 | 113 |
| silesia/osdb zlib -6 | 9.6 | 2.75 | 444 | 445 | 495 | 503 | 515 | 459 | 157 | 162 |
| silesia/reymont zlib -6 | 6.3 | 3.6 | 474 | 479 | 600 | 609 | 450 | 434 | 162 | 166 |
| silesia/samba zlib -6 | 20.6 | 3.96 | 547 | 557 | 666 | 682 | 586 | 513 | 187 | 196 |
| silesia/sao zlib -6 | 6.9 | 1.34 | 279 | 283 | 298 | 301 | 313 | 272 | 108 | 109 |
| silesia/webster zlib -6 | 39.5 | 3.42 | 418 | 420 | 519 | 511 | 395 | 393 | 151 | 158 |
| silesia/x-ray zlib -6 | 8.1 | 1.35 | 226 | 230 | 242 | 244 | 283 | 240 | 95 | 98 |
| silesia/xml zlib -6 | 5.1 | 7.81 | 844 | 861 | 1,121 | 1,147 | 829 | 672 | 246 | 264 |
| silesia (all 12 files) zlib -1 | 202.1 | 2.79 | 404 | 409 | 460 | 465 | 372 | 394 | 145 | 154 |
| silesia (all 12 files) zlib -6 | 202.1 | 3.09 | 441 | 444 | 510 | 515 | 401 | 431 | 151 | 162 |
| silesia (all 12 files) zlib -9 | 202.1 | 3.11 | 438 | 444 | 506 | 516 | 396 | 400 | 153 | 163 |
| silesia (all 12 files) gzip -6 | 202.1 | 3.09 | 400 | 406 | 417 | 419 | 355 | 396 | 158 | 171 |
| silesia (all 12 files) raw deflate -6 | 202.1 | 3.09 | 502 | 504 | 526 | 534 | 374 | 434 | 172 | 194 |
| synthetic: zeros (length-258 runs, distance 1) | 64 | 1028.68 | 2,630 | 2,798 | 6,367 | 7,445 | 1,138 | 1,237 | 313 | 389 |
| synthetic: random bytes (stored blocks) | 16 | 1 | 2,397 | 2,610 | 6,013 | 6,974 | 2,348 | 790 | 612 | 774 |
| synthetic: ACGT (literals, 2-bit codes) | 16 | 3.5 | 524 | 531 | 634 | 633 | 475 | 450 | 171 | 182 |
| synthetic: period-3 pattern (short-distance matches) | 16 | 1027.89 | 1,242 | 1,277 | 6,612 | 7,758 | 1,446 | 1,014 | 413 | 498 |
| synthetic: period-13 pattern | 16 | 514.81 | 926 | 958 | 6,225 | 7,520 | 1,503 | 1,029 | 435 | 261 |
| silesia/samba huffman-only | 20.6 | 1.53 | 190 | 191 | 236 | 238 | 321 | 238 | 100 | 99 |
| silesia/samba fixed codes | 20.6 | 3.49 | 596 | 607 | 747 | 760 | 610 | 531 | 190 | 199 |

Reading: on the whole Silesia corpus the product (SIMD) is faster than both of Node's native figures in this run, the scalar oracle is roughly 15 % slower than the product, and both are about 3× pako. Node's streaming figure varies between runs (431 here, 528 in the previous run of the same benchmark), so "about level with native zlib" is the fair summary. Native zlib is ahead on literal-dominated data (Huffman-only, x-ray, sao). The wasm builds are well ahead on long matches and stored blocks, where the cost is copying and Adler-32.

### 7.2 Many small streams and pack scanning

20,000 zlib streams of 40–1,040 plain bytes, back to back (`lib/bench/bench.mjs`):

| implementation | throughput |
|---|---|
| wasm scalar (finds each end itself) | 91 MiB/s in, 361k streams/s |
| wasm simd (finds each end itself) | 96 MiB/s in, 381k streams/s |
| node inflateSync per stream (ends given) | 35 MiB/s in, 140k streams/s |
| pako per stream (finds each end itself) | 11 MiB/s in, 45k streams/s |

(5.02 MiB compressed, 10.26 MiB plain. Node is given each stream's exact end; it cannot find it. Its figure is dominated by per-call overhead and is shown for context, not as a like-for-like comparison.)

Pack scanning, discard mode, 64 KiB chunks, budget 256 KiB (`node git/bench/scan.mjs <repo> <reps>`), MB/s of pack input:

| pack | scalar oracle | product (SIMD, -Oz) |
|---|---|---|
| express (10.3 MB, 33,777 objects) | 137.0 MB/s, 449k objects/s | 146.0 MB/s, 479k objects/s |
| git/git (330.4 MB, 426,492 objects) | 129.1 MB/s, 167k objects/s | 140.9 MB/s, 182k objects/s |

### 7.3 Before / after each optimisation: `node lib/bench/ablation.mjs`

All variants are built from snapshots of `20-inflate.wat` (`lib/bench/history/`) and measured in one session, best of 11. "long" = silesia samba + dickens, zlib −6, discard, MiB/s out. "small" = the 20,000 small streams, MiB/s in.

| variant | scalar long | scalar small | SIMD long | SIMD small |
|---|---|---|---|---|
| step 0: baseline (byte-wise bit pulls, full 2^10/2^8 tables, no literal chaining) | 455 | 71 | 551 | 75.2 |
| step 0 + chained literals | 470 | 69.7 | 573 | 72.8 |
| step 1: + adaptive-root doubling table build | 473 | 78 | 564 | 82 |
| step 2: + 8-byte refill in every state, inner code-length loops | 486 | 85.3 | 583 | 90 |
| final: + zero-run skipping in table build | 487 | 90.3 | 586 | 95.7 |
| final, chained literals off | 486 | 93.2 | 580 | 97.8 |
| final, instrumented (counters compiled in) | 486 | 89.5 | 583 | 95 |
| final, after wasm-opt -Oz (SIMD column = the shipped product) | 485 | 93.3 | 595 | 96.9 |

Pack scan of express with the same builds (`node git/bench/scan.mjs /tmp/ex 25 exp/v0.scalar …`, measured in the previous round), MB/s in:

| build | scalar | SIMD |
|---|---|---|
| before the result block / single-call API (about 15 wasm calls per entry) | ≈ 115 | ≈ 120 |
| step 0 (one wasm call per entry) | 119.7 | 125.5 |
| step 1 (table build) | 125.3 | 133.7 |
| step 2 (refill everywhere) | 133.4 | 136.4 |
| final, as assembled | 136.2 | 144.8 |
| final, this round (scalar oracle / -Oz product) | 137.0 | 146.0 |

The first row was measured before the API change with the previous scanner and is less precise (two runs: 115.4 and 119.6 for scalar and SIMD; an earlier run on a busy machine gave 87 and 115).

**The requested 2× on pack scanning was not reached: the result is about 1.2×.** See §7.5 for where the time goes.

**`wasm-opt -Oz`.** Interleaved A/B (`node git/bench/ab.mjs 25 …`, best of 25 rounds, builds measured round-robin):

| build | bytes | small streams MiB/s | pack scan MB/s | long stream MiB/s |
|---|---|---|---|---|
| product: SIMD, `-Oz` | 7,049 | 97.6 | 147.8 | 680 |
| SIMD as assembled | 8,343 | 97.1 (−0.6 %) | 149.4 (+1.1 %) | 687 (+1.0 %) |
| scalar oracle, as assembled | 8,259 | 92.1 (−5.7 %) | 138.5 (−6.3 %) | 576 (−15.3 %) |

`-Oz` removes 1,294 bytes (15.5 %) and changes speed by about 1 % either way, which is inside the noise.

**Third round of table-build experiments: nothing adopted.** The rule was to keep only what is at least 3 % better on the small-stream and pack-scan benchmarks. All variants were built from the same sources with one switch each, passed through `-Oz`, and measured interleaved (same command, 25 rounds). The experimental sources are archived in `lib/bench/experiments/`; `node lib/bench/variants.mjs` rebuilds the variants.

| variant | bytes after `-Oz` | small streams | pack scan | long stream |
|---|---|---|---|---|
| base (switches off) | 7,195 | 96.3 MiB/s | 146.4 MB/s | 679 MiB/s |
| reuse the code-length table when its 19 lengths equal the previous block's | 7,217 | +0.6 % | +0.2 % | −0.2 % |
| distance table built lazily at the first distance code | 7,281 | −1.4 % | −1.1 % | −2.0 % |
| v128 loops instead of `memory.copy`/`memory.fill` in table construction | 7,287 | −0.3 % | +0.7 % | +1.5 % |
| all three | 7,395 | −2.1 % | −1.2 % | −1.8 % |

None reaches 3 %; all are within about 2 % of the base, in both directions. The sources were reverted to the state before the experiment (the product is again 7,049 bytes). Why: a profile with the three table builds separated (`$build` called through three named wrappers) shows that of the small-stream time, the literal/length table is 21 %, the distance table 4.9 % and the code-length table 4.2 %. The two small tables are the only ones these ideas touch, a lazily built distance table is needed anyway in almost every block of these workloads, and identical code-length codes in consecutive blocks are rare.

**Literal-pair table entries were not implemented.** They would add work to the literal/length table build, which is the measured bottleneck of both target benchmarks, so they could not have met the 3 % rule there. They might help long literal-heavy streams; that was not measured.

**Fast-table root sizes**, same interleaved harness, `-Oz` builds:

| LROOT / DROOT | small streams | pack scan | long stream |
|---|---|---|---|
| 10 / 8 (shipped) | 96.4 MiB/s | 146.8 MB/s | 678 MiB/s |
| 9 / 7 | +0.2 % | −2.4 % | −2.9 % |
| 9 / 6 | −0.2 % | −3.3 % | −4.3 % |
| 8 / 6 | −3.4 % | −20.4 % | −15.5 % |
| 11 / 8 | 0.0 % | +0.4 % | +1.3 % |

Other findings:

- Chained literals: within noise on these corpora.
- `wasm-opt -O3` instead of `-Oz` (previous round): within ±2 % on speed, 7,009 / 7,124 bytes.

### 7.4 SIMD, per component

| component | scalar oracle | product (SIMD) | workload |
|---|---|---|---|
| Adler-32 | 2,547 MiB/s | 8,431 MiB/s | 32 MiB, `bench.mjs` |
| CRC-32 (table-based in both) | 1,706 | 1,735 | 32 MiB; Node native `zlib.crc32`: 2,324 |
| match copy, distance 1 | 2,798 | 7,445 | zeros (includes Adler-32) |
| match copy, distance 3 | 1,277 | 7,758 | period-3 pattern (swizzle path) |
| match copy, distance 13 | 958 | 7,520 | period-13 pattern (swizzle path) |
| stored blocks | 2,610 | 6,974 | random bytes (`memory.copy` in both; the gain is Adler-32) |
| whole decoder, real data | 444 | 515 | Silesia, all files, level 6 |
| whole decoder, literal-heavy | 191 | 238 | Huffman-only |
| small streams (MiB/s of input) | 91 | 96 | 20,000 streams |

Huffman decoding is serial and dominates on real data, so the large component gains shrink to 5–25 % end to end. CRC-32 stays table-based (wasm SIMD has no carry-less multiply); the figures are in the table.

### 7.5 CPU profile: `node --cpu-prof … lib/bench/profile.mjs <stream|small> inflate.simd`

Self time, final SIMD sources as assembled (measured in the previous round; the `-Oz` product has no name section, and its named twin inlines some of these functions). Function names come from the wasm name section. The benchmark compresses its own input first; that share (`processChunkSync`, 23 % and 13 % of the samples) is excluded and the rest rescaled to 100 %:

| function | long stream (silesia/samba) | 20,000 small streams |
|---|---|---|
| `inflate` (decode loop and state machine) | 85 % | 55 % |
| `build` (Huffman tables) | 1 % | 33 % |
| `adler32` | 5 % | 2 % |
| `slowsym` (codes longer than the root table) | 2 % | < 1 % |
| JS wrapper (`push` etc.) | 2 % | 1 % |

Earlier profiles, for comparison: the first scalar build on a long stream of git objects, rescaled the same way, spent 73 % in `inflate`, 11 % in `adler32` and 3 % in `build`; the first pack-scan profile (scalar, WAT scanner) showed `inflate` 59 %, `build` 19.5 %, `crc32` 6 %, `adler32` 6 %, JS 4.5 %.

Why 2× was out of reach: on small streams the decoder is the larger half of the time and is already about as fast as native zlib, and table construction is still a third after the rewrite, because each dynamic block needs three tables (code-length, literal/length, distance) and most small streams are a single dynamic block (4,016 of 5,000 in the counter run of §9). Per express object the scan takes about 2.1 µs for an average of 305 compressed and 512 inflated bytes.

### 7.6 Real workerd: `node workerd/run.mjs`

`workerd/config.capnp` loads the same `dist/*.mjs` and the same `.wasm` files (as `wasm` modules, the import style Workers supports) into one Worker and one Durable Object class. The harness inflates silesia/samba in each format, once collecting the output (SHA-256 compared with Node) and once in discard mode, runs the TransformStream wrapper fed from the request body, and scans the express pack; every result is compared with Node running the same code.

| job | module | where | MiB/s stream-out | MiB/s discard | Node, same code, MiB/s discard | max step ms | identical to Node |
|---|---|---|---|---|---|---|---|
| inflate zlib (20.6 MiB out) | scalar | worker | 491 | 528 | 552 | 3 | true |
| inflate zlib (20.6 MiB out) | scalar | durable-object | 491 | 528 | 552 | 1 | true |
| inflate zlib (20.6 MiB out) | simd | worker | 572 | 644 | 672 | 1 | true |
| inflate zlib (20.6 MiB out) | simd | durable-object | 606 | 644 | 672 | 1 | true |
| inflate gzip (20.6 MiB out) | scalar | worker | 404 | 389 | 499 | 1 | true |
| inflate gzip (20.6 MiB out) | scalar | durable-object | 458 | 479 | 499 | 1 | true |
| inflate gzip (20.6 MiB out) | simd | worker | 468 | 503 | 526 | 1 | true |
| inflate gzip (20.6 MiB out) | simd | durable-object | 468 | 503 | 526 | 1 | true |
| inflate raw (20.6 MiB out) | scalar | worker | 572 | 644 | 660 | 1 | true |
| inflate raw (20.6 MiB out) | scalar | durable-object | 589 | 644 | 660 | 1 | true |
| inflate raw (20.6 MiB out) | simd | worker | 624 | 687 | 710 | 1 | true |
| inflate raw (20.6 MiB out) | simd | durable-object | 491 | 528 | 710 | 1 | true |

| job | module | where | MB/s of pack input | Node, same code | identical to Node |
|---|---|---|---|---|---|
| pack scan express (10.3 MB, 33777 objects) | scalar | worker | 101 | 104.5 | true |
| pack scan express (10.3 MB, 33777 objects) | scalar | durable-object | 102 | 104.5 | true |
| pack scan express (10.3 MB, 33777 objects) | simd | worker | 143.1 | 142.1 | true |
| pack scan express (10.3 MB, 33777 objects) | simd | durable-object | 145.1 | 142.1 | true |

The modules loaded by workerd are the product (`inflate.simd.wasm`, 7,049 bytes) and the scalar oracle. All 36 inflate jobs (12 configurations × stream-out, discard, TransformStream) and all 4 scans returned identical results in the Worker and in the Durable Object (hashes, consumed counts, leftover lengths, per-entry digest). The SIMD module validates and runs in workerd. `performance.now()` in workerd has 1 ms resolution, so the "max step" column (a 64 KiB-budget step) only shows that single steps take at most a few milliseconds including timer granularity. At the measured throughputs a 64 KiB step corresponds to roughly 0.1–0.2 ms of decoding (computed from the MiB/s figures, not measured per step).

## 8. Budget and output-piece sizes observed

From the instrumented build (`lib/bench/stats.mjs`):

- With budget 65,536 the largest step did 119,660 bytes of work (input + output), within the 2 × budget bound.
- With budget 1,024 the largest step did 2,048.
- High-water marks: window/output region 98,304 (its full size), input region 63,488 (its full size). No access outside them (§4.4).

## 9. Instrumented build

`lib/build/inflate.instr.wasm` and `inflate.simd.instr.wasm` are the same sources with the `;;@I` lines enabled. `stat(i)` returns: 0 bytes in, 1 bytes out, 2 stored blocks, 3 fixed blocks, 4 dynamic blocks, 5 table builds, 6 fast-loop symbols, 7 fast-loop root-table misses, 8 careful-path symbols, 9 careful-path root-table misses, 10 step calls, 11 maximum work of one step, 12 high-water of the window/output region, 13 high-water of the input region, 14 window slides. `stat_reset()` clears them.

Counters from `node --expose-gc lib/bench/stats.mjs` (scalar and SIMD builds give the same counts):

| workload | dynamic / fixed / stored blocks | table builds | fast-loop symbols | root-table misses | careful-path symbols | steps | slides |
|---|---|---|---|---|---|---|---|
| silesia/samba, level 6, budget 64 KiB | 237 / 0 / 0 | 711 | 3,858,644 | 29,721 (0.8 %) | 16,519 (0.4 %) | 415 | 329 |
| same, budget 1 KiB | 237 / 0 / 0 | 711 | 2,764,911 | 21,470 | 1,110,252 (29 %) | 21,151 | 329 |
| silesia/x-ray, level 9 | 388 / 0 / 0 | 1,164 | 6,315,957 | 13,360 (0.2 %) | 29,832 | 229 | 128 |
| random 8 MiB | 0 / 0 / 513 | 0 | 0 | 0 | 0 | 257 | 127 |
| 5,000 small streams | 4,016 / 678 / 306 | 12,048 | 1,145,227 | 0 | 37,381 (3 %) | 10,000 | 0 |

Overhead of the instrumentation, from the ablation run: long stream -0.2 % (scalar) and -0.5 % (SIMD); small streams -0.9 % and -0.7 % relative to the release build. That is inside the run-to-run noise; the counters are global increments on paths that are already doing memory writes.

## 10. Limitations and things not achieved

- **Pack-scan speed-up target (> 2×) not met**: about 1.2× over the pre-optimisation build (§7.3, §7.5).
- **The third round of table-build optimisations produced nothing worth keeping** (§7.3): code-length-table reuse, a lazy distance table and v128 table doubling each measured within about 2 % of the base. **Literal-pair entries were not implemented.**
- **The full suite was run once on the final binaries, not after each change of this round.** Between changes the quick suite was run (about 3 minutes: sampled corpus, 60,000 fuzz inputs with the Python check, sanitizer, API tests, the small packs). The experimental variants of §7.3 were only fuzzed briefly (60,000 inputs, 0 mismatches) before they were measured and dropped; the bounds sanitizer was not adapted to them.
- **CRC-32 slice-by-16 was not implemented or measured.** CRC-32 is 5–6 % of a pack scan and entries average about 300 bytes, so the possible gain is around 1–2 %; it would also cost 8 KiB of the input region. Still slice-by-8.
- **No combined literal-pair table entry**, and no libdeflate-style precomputed-extra-bits entries. The fast loop is zlib `inflate_fast`-like with a 64-bit buffer and literal chaining.
- **Native zlib is faster on literal-dominated data** (Huffman-only: 238 vs 308 MiB/s; x-ray: 242 vs 280).
- **Compression is not implemented** (out of scope).
- **gzip**: stops after the first member (documented behaviour; the caller re-inits for the next). FNAME/FCOMMENT/FEXTRA contents are skipped, not exposed. Node's gunzip is not used as a gzip reference in the tests; Python's zlib-ng is.
- **Preset dictionaries** are rejected.
- **Output pieces** are at most 98,304 bytes and budgets above 65,536 output bytes have no further effect per step, because the output room is 64 KiB.
- **`maxOutput`/`expectedSize` above 2^53** are not representable through the f64 parameter; `totalIn`/`totalOut` are exact up to 2^53.
- **The TransformStream wrapper copies each output chunk** (`slice`), because the memory behind a view is reused by the next step.
- **Checksum helpers on host data** copy through the input region and must not be called while a stream is in progress.
- **Git layer verification is lighter than the library's**: four real packs, checkpoint/resume at every boundary, 24,000 mutated packs against `git index-pack`, and in-test references for the pkt-line reader, delta applier and writers on 20,000 random cases each. The pkt-line reader has not been tested against a real git client or server. The pack fuzzer uses SHA-1 packs only.
- **git's "duplicate base" rule is not implemented** in the git layer (§4.1).
- **Git layer limits**: sizes and offsets up to 2^53; packs up to 2^46 bytes for OFS_DELTA arithmetic; pkt-line total length capped at 65,520.
- **`PackScanner.push` processes the whole chunk it is given** (each inflate step is bounded, the number of steps per `push` is bounded by the chunk size). A caller that needs to yield more often passes smaller chunks.
- **Benchmarks ran on a shared 2-vCPU machine**; individual figures move by a few percent between runs, and one early measurement on a busy machine was 25 % low.
- **Only one extra real-world repository** (git/git) was cloned besides express; the REF_DELTA and SHA-256 packs were produced locally (`git pack-objects` without `--delta-base-offset`; a small `--object-format=sha256` repository with binary files).

## 11. Reproduce

```
npm i                                   # wabt, binaryen, workerd, pako
./run-all.sh                            # all correctness evidence (lib/logs, git/logs)
node lib/bench/bench.mjs                # throughput tables
node lib/bench/ablation.mjs             # before/after per optimisation, wasm-opt, instrumented
node --expose-gc lib/bench/stats.mjs    # counters, heap growth, instantiation
node git/bench/scan.mjs /tmp/ex 25      # pack scan
node git/bench/ab.mjs 25 a=x.wasm b=y.wasm   # interleaved A/B of builds (small streams, pack scan, long stream)
node lib/bench/variants.mjs             # rebuild the non-adopted experiment variants
node workerd/run.mjs                    # Worker + Durable Object
```

Corpora used: `/tmp/ex` (expressjs/express, bare), `/tmp/corpus/gitgit` (git/git, bare), `/tmp/corpus/exref.git`, `/tmp/corpus/s256.git`, `/tmp/corpus/silesia-x` (Silesia files from github.com/MiloszKrajewski/SilesiaCorpus, unzipped), `/tmp/corpus/synth.bin` (generated by `lib/test/gen_corpus.py`, 1.8 GB).
