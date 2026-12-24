# Design

The source, `src/inflate.wat`, says what each part does. This page says why it is built this way, and why it is believed to be right.

## The shape

**A step machine, not a function.** An inflater that is one long loop is simple until the input ends in the middle of a code, or the caller wants control back. So the decoder is a set of states and a `step(budget)` that runs them until the budget, the input or the room for output is used up. Everything it needs to go on is in globals and memory. Cutting a stream into pieces cannot change its meaning, and the tests hold it to that down to one byte in and one byte out.

**One instance per stream.** State lives at constant addresses, so the inner loop has no base pointer to carry, and two streams cannot reach each other's data. An instance is 192 KiB and takes tens of microseconds to make.

**The memory is fixed.** Three pages, minimum and maximum. In order: results and small tables, the CRC table, decoding tables, 64 KiB of input, and 96 KiB of output, of which 32 KiB serve as deflate's window. Output is written straight ahead. When less than 1 KiB of room is left, the last 32 KiB move down to the start, so a match never has to wrap around.

**No optimiser.** `tools/wat.js` turns each instruction in the source into one in the binary. That makes the source the thing to review and the thing to tune, and the build needs nothing but Node. `tests/disassemble.js`, which shares no code with the assembler, reads the binary and the source and finds the same instructions in both. What an optimiser does to size here can be done in the source: constant offsets in loads, one place where states drop their bits, no exports that nobody calls. What it does for speed the engine does again anyway.

The WAT has one extension, named constants, because a memory layout without names is unreadable. `node build.js --wat` prints standard WAT, for comparing with another assembler:

```sh
node build.js --wat > inflate.wat && wat2wasm inflate.wat -o other.wasm && cmp other.wasm lib/inflate.wasm
```

**JavaScript with a declaration file, not TypeScript.** Compiling TypeScript takes a compiler, and that is a dependency. `lib/zlibwasm.js` runs as it is. Its JSDoc types are strict: an editor with TypeScript checks it through `jsconfig.json`, as does `tsc -p jsconfig.json` if you have it.

## Decoding

**Tables.** Codes up to 11 bits (8 for distances) decode with one lookup. Longer ones, which a compressor gives only to rare symbols, take a second: the first entry says where a small table for the rest of the code is. The first level for literals is as large as the longest code in it needs, up to 2^11, and is filled by doubling, so a small block pays for a small table. An entry says all there is to know about a symbol: how many bits to take, how many of them are the code, the base value, and a mask for the extra bits.

With the second levels a table of literals and lengths takes up to 2,340 entries, and one of distances up to 400. `tests/enough.js` finds these numbers by searching all complete codes, as zlib's `enough.c` does, and the tests decode streams with the codes that reach them.

**The fast loop** is a function of its own, `$fast`, and calls nothing. That matters more than any single instruction in it: as part of `$step`, with its many variables and a call for long codes, most of what it used was in memory, not in registers. It runs while 8 bytes of input and 296 bytes of room are left. Each round loads 8 bytes, which makes at least 54 bits, and decodes up to three literals, or up to two and a match. That order needs no test for bits before the distance: 42 are the most that comes before it. Then 39 bits are needed, 15 for the distance code, 13 extra, and 11 to look up what follows before the match is copied, so that the next round does not wait for that lookup.

The bit buffer is kept two bits higher than it need be. An entry is 4 bytes, so the buffer and-ed with a mask is the offset of the entry, without a shift, and that is on the one path that everything else waits for.

Matches are copied 32 bytes at a time. If the distance is shorter than 16, the pattern is first spread over 16 bytes with a shuffle.

**Two literals at once.** Where two codes fit in 11 bits, one entry can hold both literals. Making such entries (`$pair`) costs as much as decoding a few kilobytes, and only pays where literals with short codes follow each other. So it is left until the fast loop has made 2 KiB of a block, and then done only if a tenth of the table would hold pairs, which the code lengths tell. A table with less than 11 bits is doubled up to that first, or a small alphabet, which gains most, would have no pairs.

**The careful path** does the same one symbol at a time, and only believes bits that are there. At the end of input the missing bits read as zero, so a lookup can find the wrong entry; it is right exactly when its length is no more than the bits at hand, because no code is a prefix of another.

**The exact end.** Loading 8 bytes at a time reads past the end of the stream. When a step returns, whole bytes left in the bit buffer are handed back, unless it is in the middle of an item that needs them, so at the end the input position is exact. It is safe to hand them back because this same step has read them; the argument is at `$out` in the source.

## Why no access leaves its region

These hold whenever a state runs. The names are those in the source.

1. `IN <= $ip <= $iend <= IN_END`. Eight bytes are loaded only if eight are left.
2. `WB <= $wp <= $stop <= $oend <= WLIMIT`. Outside the fast loop nothing is written at or above `$stop`.
3. Bits of `$bb` at and above `$bc` are zero outside the fast loop.
4. A match starts at `$wp - $dist >= WB`. The distance is checked against the output so far when it is decoded. A slide keeps 32 KiB, and no distance is larger.
5. A round of the fast loop starts at least 296 bytes below `$oend` and writes at most 4 + 258 + 31 = 293: two entries of two literals, a match, and the rest of the last 32 bytes copied.

`$build` refuses an over-subscribed set of lengths before it writes a table, so every index it computes has at most as many bits as the table, and the second levels take up no more than the search above says. Code lengths go to `LENS` only if they stay within the 316 the header may ask for; the store that writes them may reach 15 bytes further.

An argument can be wrong, so there is a check as well. `tests/bounds.js` rewrites the module so that every load, store, copy and fill first asks whether this function may touch this region, and whether the input it reads was ever written. Random streams run on it in the test suite, and for as long as you like with `node tests/fuzz.js --bounds`. It does not notice an access to the wrong place inside the right region; that is left to the comparison with zlib.

## Checksums

**CRC-32** without tables and without a carry-less multiplication, which WebAssembly does not have. A CRC is the remainder of a polynomial division, so the message may be changed by any multiple of the divisor. The multiple used here is x^2400 + x^1240 + x^936 + x^712 + 1. All its exponents are whole bytes: a byte is removed by adding it (xor) to the bytes 145, 183, 211 and 300 places further on. For 16 bytes at once that is five loads, four xors and a store. What is left at the end, some 300 bytes, goes through the usual tables, and so does anything shorter than 600 bytes. The idea is from [Chorba](https://arxiv.org/abs/2412.16398) by Sam Russell; the multiple was found by a search for few terms at whole bytes.

**Adler-32** is a sum and a weighted sum. The weights are the same for every 32 bytes, so columns are added up first, in 16 bits, and multiplied by their weights only every 2 KiB.

## Why a step is bounded

Each pass through a state uses input bits, writes output, or moves to another state that will; no cycle does neither. So work grows with bytes in plus bytes out, with one exception: a dynamic block builds three tables, and its header can be as short as a dozen bytes. So each block counts as 1 KiB of input on top of its bytes (`BLOCKCOST`), and what the blocks count for is no longer there for the rest of the step to read. That keeps one step from doing the worst of both: many tables, and then as many slow codes as fit. `tests/work.test.js` holds steps to a number of operations, for streams made to come near it. `node bench/bench.js` prints the longest step for such streams, and for others made to be slow, such as those in which most codes need the second lookup.

## Agreement with zlib

A stream is sound, truncated or corrupt exactly when zlib says so. That includes its special cases: a distance code with a single symbol, or none; a block with only an end code; a code-length code without any codes, where zlib reads on until the lengths turn out to be useless; a dictionary id read before it is refused. Two things differ on purpose. A zlib stream that needs a dictionary fails, since there is no way to supply one. And the window size in a zlib header is not looked at, beyond being a legal one: a stream whose distances reach further back than its header says is decoded, where zlib's answer depends on the size of the buffers it was given.

After an error, `consumed` is not meaningful: the fast loop and the careful path stop at slightly different places.

The references are Node's zlib, which is Chromium's fork, and, with `--python`, the zlib Python was built with.

## Streams

`inflateStream` is not a `TransformStream`, because a transformer cannot wait: it must enqueue everything a chunk expands to, and a chunk of 64 KiB can expand to 64 MiB. Instead the readable side pulls. One pull runs steps until there is output, and a write settles when its chunk has been used up. Reader and writer may both live in microtasks for as long as there is data, so after 64 full steps the event loop gets a turn, or no timer could ever stop a bomb. The two sides meet in a one-place handoff with no queue.

With `onTrailing`, the stream settles before what follows it is handed over. If that were left to the promises, their order would decide whether an error in `onTrailing` spoils a sound stream, and the engines do not agree on that order.

Instances behind `inflateSync` and the streams are reused, up to four idle ones. They are never handed out, so no caller can keep one that has gone on to another stream. Inside `lib/zlibwasm.js` the stream code has to see to that itself: after every wait it asks whether it still has its inflater.

## How it is tested

The comparison with zlib finds much, but not what zlib and the author of the test streams both overlooked, nor what isn't a matter of output at all. So there are several ways to be wrong, each with its own judge. `node --test` runs a sample of most of them; the commands go on for as long as you let them, and replay from a seed.

- **Is the output right?** `tests/fuzz.js` asks Node's and Python's zlib. `tests/exhaustive.js` asks `tests/rfc.js`, a slow decoder written from the RFCs by someone who had not seen this one, about every stream of small worlds: all byte strings up to three bytes, all codes of five symbols, every length with every distance, every cut.
- **Has everything been tried?** `tests/evolve.js` counts every path, every answer of a comparison and every near miss, and keeps the streams that do something new. The few that go everywhere are in `tests/corpus.txt`.
- **Does it stay in its memory?** `tests/bounds.js` checks each access against the regions above, and that a stream reads only what it has written itself.
- **Does a stream leave anything behind?** `tests/states.js` makes random calls on a used inflater and on a new one, with the memory in between overwritten. Nobody may see a difference.
- **How much work can input cause?** `tests/probes.js` counts operations, so the bound of a step is a test and not a benchmark. `tests/rounds.test.js` does the opposite: it fails if a fast path is no longer taken.
- **Do the streams keep their word?** `tests/lives.js` reads, writes, aborts, cancels and reuses chunks in any order, and compares with a model.
- **Is the binary what the source says, everywhere?** `tests/disassemble.js` reads both without the assembler's help. `tests/engines.js` compares compilers.
- **Would the tests notice?** `tests/mutate.js` plants bugs in the source, the wrapper and the assembler. `tests/equivalent.js` lists those that nobody can notice, with the reason.

## Not done

- **Compression.** Out of scope.
- **Preset dictionaries.**
- **Threads, or several streams per instance.** Use several instances.
- **A build without SIMD.** Every current engine has it.
