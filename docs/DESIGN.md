# Design

The source, `src/inflate.wat`, says what each part does. This page says why it is built this way, and why it is believed to be right.

## The shape

**A step machine, not a function.** An inflater that is one long loop is simple until the input ends in the middle of a code, or the caller wants control back. So the decoder is a set of states and a `step(budget)` that runs them until the budget, the input or the room for output is used up. Everything it needs to go on is in globals and memory. Cutting a stream into pieces cannot change its meaning, and the tests hold it to that down to one byte in and one byte out.

**One instance per stream.** State lives at constant addresses, so the inner loop has no base pointer to carry, and two streams cannot reach each other's data. An instance is 192 KiB and takes some 40 to 110 microseconds to make in Node, and a millisecond or two in Bun.

**The memory is fixed**, for every stream and every `Inflater`: three pages. In order: results and small tables, the CRC table, decoding tables, 64 KiB of input, and 88 KiB of output, of which 32 KiB serve as deflate's window. So a step makes 56 KiB at most, except the first of a stream, which has no window to keep yet and can make 64 KiB. Output is written straight ahead. When less than 1 KiB of room is left, the last 32 KiB move down to the start, so a match never has to wrap around. `$grow` can put more pages behind the output, up to 128 of them. Only `inflateSync` asks for that, for an instance that nobody else gets to see. When that room is used up too, the last 32 KiB move to the place 88 KiB below the end of memory, and all output below that place stays where it is.

**No optimiser.** `tools/wat.js` turns each instruction in the source into one in the binary. That makes the source the thing to review and the thing to tune, and the build needs nothing but Node. `tests/disassemble.js`, which shares no code with the assembler, reads the binary and the source and finds the same instructions in both. What an optimiser does to size here can be done in the source: constant offsets in loads, one place where states drop their bits, no exports that nobody calls. For speed there is the engine's own optimiser.

The WAT has one extension, named constants, because a memory layout without names is unreadable. `node build.js --wat` prints standard WAT, and [WABT](https://github.com/WebAssembly/wabt) makes the same file of it, byte for byte (tried with version 1.0.39):

```sh
node build.js --wat > inflate.wat && wat2wasm inflate.wat -o other.wasm && cmp other.wasm lib/inflate.wasm
```

**JavaScript with a declaration file, not TypeScript.** Browsers and Workers do not run TypeScript, and Node does not in `node_modules`. So it would take a compiler, and that is a dependency. `lib/zlibwasm.js` runs as it is. Its JSDoc types are strict: an editor with TypeScript checks it through `jsconfig.json`, as does `tsc -p jsconfig.json` if you have it.

## Decoding

**Tables.** Codes up to 11 bits (8 for distances) decode with one lookup. Longer ones, which a compressor gives only to rare symbols, take a second: the first entry says where a small table for the rest of the code is. The first level for literals is as large as the longest code in it needs, up to 2^11, and is filled by doubling, so a small block pays for a small table. An entry says how many bits to take, how many bytes that makes, and either those bytes or which length or distance it is and where its extra bits begin.

With the second levels a table of literals and lengths takes up to 2,340 entries, and one of distances up to 400. `tests/enough.js` finds these numbers by searching all complete codes, as zlib's `enough.c` does, and the tests decode streams with the codes that reach them.

**Two codes in one entry.** The bits that index the table often hold more than one code, so one entry can stand for two literals, or for a whole match: the length with its extra bits, and the code of the distance. Only the extra bits of the distance stay outside, because they are many and seldom the same twice. A length has one byte in the entry. 258 does not fit there and goes as 227, which as a length of its own always comes alone, like all from 227 to 257. In real text, source code and machine code about 80 of 100 matches fit in 11 bits like this, in small JSON files about 60, and in the generated text and JSON of `bench/workloads.js` 95 to 97.

Such entries take 1 to 3 microseconds to make, in which about a kilobyte of input could be decoded. So it is left until the fast loop has made 128 bytes of a block, or 2 KiB if there is little input or room left when the block begins, and it is never done for the fixed code; `$join` in the source is that second pass. What follows a code in the index is the beginning of the next one, whatever the first code was. So `$join` first writes down what can follow, once, and then adds it to the entries of each code four at a time. With at least 2 KiB of input at hand it makes the table twice as large as well, 2^12 entries. That finds more to join, but is a loss for less.

**The fast loop** is a function of its own, `$fast`, whose loop calls nothing. That matters more than any single instruction in it: as part of `$step`, with its many variables and a call for long codes, most of what it used was in memory, not in registers. It runs while 8 bytes of input and 516 bytes of room are left. If there is less room because the memory ends, so does the step: the next one moves the window first, and can go on at full speed. Each round loads 8 bytes twice, which makes at least 54 bits each time, and takes four entries.

What comes next, a literal or a match, is what a processor cannot foresee, and each wrong guess costs about as much as decoding two entries. So the loop doesn't ask. Every entry copies 32 bytes to the output and then moves on by as many as count. For a match they come from its distance back; for literals they come from the table, whose entry has the literals in it, byte by byte. Only what does not fit this leaves the straight path: matches of more than 32 bytes, those so close that they overlap what is copied at once, codes that need the second level, a length whose distance is not in its entry, and the end of the block.

Everything waits for one chain: an entry says how many bits to drop, and what is next in the buffer then says which entry follows. So that chain comes first and has no instruction too many. The bit buffer is kept two bits higher than it need be: an entry is 4 bytes, so the buffer and-ed with a mask is the offset of the entry, without a shift. A shift looks only at the low six bits of its count, and those of an entry are the number of bits, so the entry itself is the count. The next entry is looked up before the copy of this one, for the same reason.

The loop exists three times. `$fast` can do everything. `$fastw` takes over once there are 32 KiB of output and the table has 2^12 entries, which is most of the time in anything large: its mask is a constant, and no distance can reach too far back, so it does not ask. `$fastl` is the same, but copies 64 bytes for every entry, so matches of up to 64 bytes stay on the straight path. That is slower, unless a block has many of them; `$join` sees that from the lengths of the codes. One function that chooses inside its loop would be 2 KB smaller and 3 percent slower. `tests/rounds.test.js` checks that the three differ in nothing else.

Longer matches are copied 64 bytes at a time. If the distance is shorter than 16, the pattern is first spread over 16 bytes with a shuffle.

**Whose ideas these are.** Most of the techniques are not new. In [libdeflate](https://github.com/ebiggers/libdeflate) by Eric Biggers: filling a table by doubling, stepping through bit-reversed codes, entries made from a template per symbol, keeping the bit buffer from before the shift for the extra bits, and looking up the next entry before the copy. In Intel's [ISA-L](https://github.com/intel/isa-l): several literals in one entry. In rapidgzip by Maximilian Knespel and in [Blood](https://github.com/anomalyco/blood)'s standard library: a length and its distance in one entry. That it pays off in WebAssembly, with a table of 12 bits and two entries per refill, comes from Blood. Blood also treats literals and short matches alike, with one copy of 32 bytes for both and no branch between them.

**The careful path** does the same one symbol at a time, and only believes bits that are there. At the end of input the missing bits read as zero, so a lookup can find the wrong entry; it is right exactly when its length is no more than the bits at hand, because no code is a prefix of another.

**The exact end.** Loading 8 bytes at a time reads past the end of the stream. When a step returns, whole bytes left in the bit buffer are handed back, unless it is in the middle of an item that needs them, so at the end the input position is exact. It is safe to hand them back because this same step has read them; the argument is at `$out` in the source.

## Why no access leaves its region

These hold whenever a state runs. The names are those in the source.

1. `IN <= $ip <= $iend <= IN_END`. Eight bytes are loaded only if eight are left.
2. `WB <= $wp <= $stop <= $oend <= $wend`, and `$wend` is where memory ends. Outside the fast loop nothing is written at or above `$stop`.
3. Bits of `$bb` at and above `$bc` are zero outside the fast loop.
4. A match starts at `$wp - $dist >= WB`. The distance is checked against the output so far when it is decoded, or `$wp` is at least 32 KiB above `WB`. A slide keeps 32 KiB, and no distance is larger.
5. A round of the fast loop starts at least 516 bytes below `$oend` and writes at most 3 × 64 + 5 × 64 = 512: three entries of up to 64 bytes, and a match of up to 258 bytes in pieces of 64.

`$build` refuses an over-subscribed set of lengths before it writes a table, so every index it computes has at most as many bits as the table, and the second levels take up no more than the search above says. Code lengths go to `LENS` only if they stay within the 316 the header may ask for; the store that writes them may reach 15 bytes further.

The 32 or 64 bytes copied for a match may lie partly beyond what has been written, at `$wp` or above. They are then written over by what comes next, or lie above the end of the output, where nobody looks. Those copied for literals come from the table and what is next to it.

An argument can be wrong, so there is a check as well. `tests/bounds.js` rewrites the module so that every load, store, copy and fill first asks whether this function may touch this region, and whether the input it reads was ever written. Random streams run on it in the test suite, and for as long as you like with `node tests/fuzz.js --bounds`. It does not notice an access to the wrong place inside the right region; that is left to the comparison with zlib.

## Checksums

**CRC-32** without tables and without a carry-less multiplication, which WebAssembly does not have. A CRC is the remainder of a polynomial division, so the message may be changed by any multiple of the divisor. The multiple used here is x^2400 + x^1240 + x^936 + x^712 + 1. All its exponents are whole bytes: a byte is removed by adding it (xor) to the bytes 145, 183, 211 and 300 places further on. For 16 bytes at once that is five loads, four xors and a store. What is left at the end, some 300 bytes, goes through the usual tables, and so does anything shorter than 600 bytes. The idea is from [Chorba](https://arxiv.org/abs/2412.16398) by Sam Russell; the multiple was found by a search for few terms at whole bytes.

**Adler-32** is a sum and a weighted sum. The weights are the same for every 64 bytes, so columns are added up first, in 16 bits, and multiplied by their weights only every 2 KiB.

## Why a step is bounded

Each pass through a state uses input bits, writes output, or moves to another state that will; no cycle does neither. So work grows with bytes in plus bytes out, with two exceptions. Moving the window copies 32 KiB, at most once per step. And a dynamic block builds three tables, while its header can be as short as a dozen bytes. So each block counts as 1 KiB of input on top of its bytes (`BLOCKCOST`), and `$join` as two more, and what the blocks count for, less an eighth of the budget, is no longer there for the rest of the step to read. That keeps one step from doing the worst of both: many tables, and then as many slow codes as fit. `tests/work.test.js` holds steps to a number of operations, for streams made to come near it. `node bench/bench.js` prints the longest step for such streams, and for others made to be slow, such as those in which most codes need the second lookup.

## Agreement with zlib

A stream is sound, truncated or corrupt exactly when zlib says so. That includes its special cases: a distance code with a single symbol, or none; a block with only an end code; a code-length code without any codes, where zlib reads on until the lengths turn out to be useless; a dictionary id read before it is refused. Two things differ on purpose. A zlib stream that needs a dictionary fails, since there is no way to supply one. And the window size in a zlib header is not looked at, beyond being a legal one: a stream whose distances reach further back than its header says is decoded. So does zlib when it is told to use a 32 KiB window (`windowBits` 15, as in Python); when it takes the size from the header, as in Node, its answer depends on the size of the buffers it was given.

After an error, `consumed` is not meaningful: the fast loop and the careful path stop at slightly different places.

The references are Node's zlib, which is Chromium's fork, and, with `--python`, the zlib Python was built with.

## Output in one piece

`inflateSync` returns one array, but often nobody knows how large it will be. Memory that a process touches for the first time is slow, because the system has to find it and fill it with zeros: about 0.2 ms per megabyte here, where decoding a megabyte of text takes about 1 ms. So the output stays in the module at first, whose memory grows with it by up to 8 MiB, and is copied once at the end, into an array of the right size. That instance is kept for good: if the garbage collector could take it, making it again would cost more than the saved copy is worth. What does not fit goes on as in a stream, 56 KiB at a time, into blocks that are kept as well, and is copied twice. The same goes for small input that takes more than one step, and for .gz files with several members, which do without the large instance. The blocks, up to a megabyte in one and 24 MiB in all, are held by a weak reference: the garbage collector may take them whenever no call is using them, though not before the current turn of the event loop is over, and in a process that does nothing it may never come. They hold what the last calls made, but no caller gets to see one. A call takes them all while it runs, so that a call from inside it, by way of a getter or a species, does not write into them. With `expectedSize`, and with `gunzipSync` if the file has only one member, there is only one copy, straight into the final array. After more than 16 MiB of output, the blocks that this call did not need are let go before the final array is made, or there would be three copies. In Node the final array comes from `Buffer.allocUnsafeSlow`, which leaves out the zeros. It is filled to the last byte before anybody sees it, and `tests/buffers.test.js` checks that. `tests/leftovers.test.js` fills all shared memory with a pattern and lets calls break off at each allocation, copy and call into the module; the next call must see nothing of it.

## Streams

`inflateStream` is not a `TransformStream`, because a transformer is not told when the reader wants more: within one call it can only enqueue everything the chunk expands to, and a chunk of 64 KiB can expand to 64 MiB. Instead the readable side pulls. One pull runs steps until there is output, and a write settles when its chunk has been used up. Reader and writer may both live in microtasks for as long as there is data, so the event loop has to get its turns, or no timer could ever stop a bomb. The two sides share the chunk that is being written, and there is no queue.

The streams share what they may do between two turns: 2 MiB of work, or as much as takes 2 ms if it is slow, as hostile input takes ten times as long as text for each byte. With a budget for each stream, a hundred of them would hold the event loop up a hundred times as long. Once the budget is used up, whoever wants a step gets in line, and in the next turn the steps are taken in that order, by the function that the event loop has called and not by the streams, until the budget is used up again. Whoever wants another one stands at the end of the line, so nobody is overtaken. That function runs in the name of whoever asked for the turn, though. So a step only makes its output, and the stream it belongs to hands it on. Otherwise what a request has put behind its stream would run in the AsyncLocalStorage context of another one; `tests/context.test.js` looks for that. And as long as anybody is left in the line, the next turn is asked for in the name of whoever stands first there, or the context of one request would go on, and all it holds with it, until nobody waits any more, which on a busy server may be never.

There are two such lanes, each with a line and a budget of its own. A stream starts in the first and changes to the second after 4 MiB of work. In a single line a small stream would wait for a step of every large one before each of its own steps, and one that comes in many small pieces takes a step for each piece: beside fifty bombs that is fifty times 64 KiB for every byte. So nobody waits for a stream that has done much, and no crowd of small ones can stop the large ones. Together the lanes hold the event loop for up to 4 ms. An inflater goes back as soon as the last byte is out, so a thousand small streams at once get by with 16.

In a Worker there are no lines, because a request must not wait for what another one has asked for: it may be gone before that comes. Each stream asks for a turn of its own there, those of a lane that come together share its budget of 1 MiB, or some more if they are many, and as the clock stands still, only bytes count. How many come together, a stream learns from how often the others have had their turn in the meantime, but it never believes in many more than the one before did: in a Durable Object that is busy with its storage a turn comes late, and would seem to be shared with a crowd. Where a Worker starts, outside of any request, it can't wait at all, so there the stream just goes on.

In browsers a turn is a message to ourselves, because timers are held back there. But no order between messages and timers is promised. In WebKit, a worker with a message waiting doesn't look at its timers, and a page that comes back from the back/forward cache has sometimes lost the message that was on its way: then a stream stood still for good. So `lib/index.js` always has a timer on its way beside the messages. If it does not come within 16 turns, no more messages are sent until it does, so the queue runs empty and every timer that is due comes too. And whichever comes first is the turn, so nobody waits for a message that is lost. In a hidden page nobody waits for a timer, since browsers hold them back for a second or more.

With `onTrailing`, the stream settles before what follows it is handed over, and the write whose chunk held the end hands it over itself. So whatever goes wrong there is that write's error by construction. If that were left to the promises, their order would decide whether an error in `onTrailing` spoils a sound stream, and the engines do not agree on that order.

Instances behind `inflateSync` and the streams are reused, up to 16 idle ones, and a stream takes one only when it has input. They are never handed out, so no caller can keep one that has gone on to another stream. Inside `lib/zlibwasm.js` the stream code has to see to that itself: wherever it waits it goes to the top of its one loop next, which asks whether it still has its inflater. The first wait is for no more than a microtask: whoever calls `read` may have used up nearly all of the stack, and a decoder that breaks off for want of it has lost its place.

## How it is tested

The comparison with zlib finds much, but not what zlib and the author of the test streams both overlooked, nor what isn't a matter of output at all. So there are several ways to be wrong, each with its own judge. `node --test` runs a sample of most of them; the commands go on, most of them for as long as you let them, and replay from a seed.

- **Is the output right?** `tests/fuzz.js` asks Node's and Python's zlib. `tests/exhaustive.js` asks `tests/rfc.js`, a slow decoder written from the RFCs, which shares no code with this one or with zlib, about every stream of small worlds: all byte strings up to three bytes, all codes of five symbols, every length with every distance symbol, every cut.
- **Is every decision taken, each way?** `tests/branches.js` runs the tests with a counter at each of them, in the module, the wrapper and the assembler, and prints who takes what and how often. Where a condition has several parts, each has to decide by itself. What cannot be taken is listed there with the reason.
- **Has everything been tried?** `tests/evolve.js` counts every path, every answer of a comparison and every near miss, and keeps the streams that do something new. The few that go everywhere are in `tests/corpus.txt`.
- **Does it stay in its memory?** `tests/bounds.js` checks each access against the regions above, and that a stream reads only what it has written itself.
- **Does a stream leave anything behind?** `tests/states.js` makes random calls on a used inflater and on a new one, with the memory in between overwritten. Nobody may see a difference.
- **How much work can input cause?** `tests/probes.js` counts operations, so the bound of a step is a test and not a benchmark. `tests/rounds.test.js` does the opposite: it fails if a fast path is no longer taken.
- **Do the streams keep their word?** `tests/lives.js` reads, writes, aborts, cancels and reuses chunks in any order, and compares with a model. `tests/orders.js` leaves nothing to luck: it tries every order of a few events, at every microtask, on a build with tiny steps, and what comes of each must be what comes of some order in which they happen one by one.
- **And in a Worker?** `tests/workerd.js` runs tests and fuzzers inside workerd, where the web streams are another implementation, and `tests/workerd-requests.js` sends requests whose clients dawdle or hang up. Both need a workerd; with its path in `WORKERD`, `node --test` runs a sample too.
- **And in a browser?** `tests/browser.html` runs the small worlds and the streams in whichever browser opens it, and `tests/webkit.js` opens it in WebKitGTK.
- **Do the counters hold?** `tests/big.js` inflates streams of more than 8 GiB.
- **Is the binary what the source says, everywhere?** `tests/disassemble.js` reads both without the assembler's help. `tests/engines.js` compares compilers.
- **Would the tests notice?** `tests/mutate.js` plants bugs in the source, the wrapper and the assembler. `tests/equivalent.js` lists those that nobody can notice, with the reason.

## Not done

- **Compression.** Out of scope.
- **Preset dictionaries.**
- **Threads, or several streams per instance.** Use several instances.
- **A build without SIMD.** Every current browser and JavaScript runtime has it.
