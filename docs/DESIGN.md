# Design

The source, `src/inflate.wat`, says what each part does. This page says why it is built this way, and why it is believed to be right.

## The shape

**A step machine, not a function.** An inflater that is one long loop is simple until the input ends in the middle of a code, or the caller wants control back. So the decoder is a set of states and a `step(budget)` that runs them until the budget, the input or the room for output is used up. Everything it needs to go on is in globals and memory. Cutting a stream into pieces cannot change its meaning, and the tests hold it to that down to one byte in and one byte out.

**One instance per stream.** State lives at constant addresses, so the inner loop has no base pointer to carry, and two streams cannot reach each other's data. An instance is 192 KiB and takes tens of microseconds to make.

**The memory is fixed.** Three pages, minimum and maximum. In order: results and small tables, the CRC table, decoding tables, 64 KiB of input, and 96 KiB of output, of which 32 KiB serve as deflate's window. Output is written straight ahead. When less than 1 KiB of room is left, the last 32 KiB move down to the start, so a match never has to wrap around.

**No optimiser.** `tools/wat.js` turns each instruction in the source into one in the binary. That makes the source the thing to review and the thing to tune, and the build needs nothing but Node. What an optimiser does to size here can be done in the source: constant offsets in loads, one place where states drop their bits, no exports that nobody calls. What it does for speed the engine does again anyway.

The WAT has one extension, named constants, because a memory layout without names is unreadable. `node build.js --wat` prints standard WAT, for comparing with another assembler:

```sh
node build.js --wat > inflate.wat && wat2wasm inflate.wat -o other.wasm && cmp other.wasm lib/inflate.wasm
```

**JavaScript with a declaration file, not TypeScript.** Compiling TypeScript takes a compiler, and that is a dependency. `lib/zlibwasm.js` runs as it is. Its JSDoc types are strict: an editor with TypeScript checks it through `jsconfig.json`, as does `tsc -p jsconfig.json` if you have it.

## Decoding

**Tables.** Codes up to 11 bits (8 for distances) decode with one lookup. Longer ones, which a compressor gives only to rare symbols, walk the canonical code length by length (`$slow`). A table is as large as the longest code in it needs, and is filled by doubling, so a small block pays for a small table.

**The fast loop** runs while 8 bytes of input and 296 bytes of room are left. Each round loads 8 bytes, which makes at least 56 bits, and decodes literals while 48 are left, then at most one match. 48 bits are enough for any match: 15 for the length code, 5 extra, 15 for the distance code, 13 extra. Matches are copied 16 bytes at a time. If the distance is shorter than that, the pattern is first spread over 16 bytes with a shuffle.

**The careful path** does the same one symbol at a time, and only believes bits that are there. At the end of input the missing bits read as zero, so a lookup can find the wrong entry; it is right exactly when its length is no more than the bits at hand, because no code is a prefix of another.

**The exact end.** Loading 8 bytes at a time reads past the end of the stream. When a step returns, whole bytes left in the bit buffer are handed back, unless it is in the middle of an item that needs them, so at the end the input position is exact. It is safe to hand them back because this same step has read them; the argument is at `$out` in the source.

## Why no access leaves its region

These hold whenever a state runs. The names are those in the source.

1. `IN <= $ip <= $iend <= IN_END`. Eight bytes are loaded only if eight are left.
2. `WB <= $wp <= $stop <= $oend <= WLIMIT`. Outside the fast loop nothing is written at or above `$stop`.
3. Bits of `$bb` at and above `$bc` are zero outside the fast loop.
4. A match starts at `$wp - $dist >= WB`. The distance is checked against the output so far when it is decoded. A slide keeps 32 KiB, and no distance is larger.
5. A round of the fast loop starts at least 296 bytes below `$oend` and writes at most 16 + 258 + 15 = 289.

`$build` refuses an over-subscribed set of lengths before it writes a table, so every index it computes has at most as many bits as the table. Code lengths go to `LENS` only if they stay within the 316 the header may ask for.

An argument can be wrong, so there is a check as well. `tests/bounds.js` rewrites the module so that every load, store, copy and fill first asks whether this function may touch this region, and whether the input it reads was ever written. Random streams run on it in the test suite, and for as long as you like with `node tests/fuzz.js --bounds`. It does not notice an access to the wrong place inside the right region; that is left to the comparison with zlib.

## Why a step is bounded

Each pass through a state uses input bits, writes output, or moves to another state that will; no cycle does neither. So work grows with bytes in plus bytes out, with one exception: a dynamic block builds three tables, and its header can be as short as a dozen bytes. So each block counts as 1 KiB of input on top of its bytes (`BLOCKCOST`). `node bench/bench.js` prints the longest step for such streams, and for streams in which every code has 15 bits, which are the slowest.

## Agreement with zlib

A stream is sound, truncated or corrupt exactly when zlib says so. That includes its special cases: a distance code with a single symbol, or none; a block with only an end code; a code-length code without any codes, where zlib reads on until the lengths turn out to be useless; a dictionary id read before it is refused. One thing differs on purpose: a zlib stream that needs a dictionary fails, since there is no way to supply one.

After an error, `consumed` is not meaningful: the fast loop and the careful path stop at slightly different places.

The references are Node's zlib, which is Chromium's fork, and, with `--python`, the zlib Python was built with.

## Streams

`inflateStream` is not a `TransformStream`, because a transformer cannot wait: it must enqueue everything a chunk expands to, and a chunk of 64 KiB can expand to 64 MiB. Instead the readable side pulls. One pull runs steps until there is output, and a write settles when its chunk has been used up. When many steps in a row make no output, the event loop gets a turn in between. The two sides meet in a one-place handoff with no queue.

Instances behind `inflateSync` and the streams are reused, up to four idle ones. They are never handed out, so no caller can keep one that has gone on to another stream. Inside `lib/zlibwasm.js` the stream code has to see to that itself: after every wait it asks whether it still has its inflater.

## Not done

- **Compression.** Out of scope.
- **Preset dictionaries.**
- **Threads, or several streams per instance.** Use several instances.
- **A build without SIMD.** Every current engine has it.
