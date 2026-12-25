# zlibwasm

zlibwasm decompresses zlib, gzip and raw deflate data in JavaScript, including when it sits inside something else, like a git pack, a PDF or your own log format. It tells you exactly where each compressed stream ends and hands back the bytes after it. The built-in `DecompressionStream` never gives you those bytes: it reports an error or drops them.

It's made for data you don't trust. Each inflater uses a fixed 192 KiB and stops at the output limit you set, and its streams let your event loop run while a decompression bomb goes off. On code, JSON and text it's [1.8 to 2.5 times as fast](#speed) as Node's own zlib, in 9,075 bytes of hand-written WebAssembly with no dependencies. If you're on Node with whole buffers, `node:zlib` is usually enough.

In detail:

- **The exact end of a stream.** A zlib stream does not say how long it is, and in a git pack, a PDF or your own log format something else follows it. You get the number of bytes it took up, and the rest back untouched, however the input was cut.
- **Work in bounded steps.** One step reads at most 64 KiB and makes at most 56 KiB. That takes about 0.1 ms, and up to [0.5 ms](#speed) for the worst streams we could build. In between, the event loop is yours.
- **Fixed memory.** 192 KiB per inflater, whatever the stream. The memory cannot grow, and the streams make output only when somebody reads it.
- **Limits that hold.** `maxOutput` stops a decompression bomb before the first byte too many; `expectedSize` holds a stream to the size its header claims.

It only decompresses.

## Use

It is not on npm. Depend on this repository:

```json
"dependencies": { "zlibwasm": "github:ivarvong/zlibwasm" }
```

Or copy `lib/` and import `./lib/index.js`, in a Cloudflare Worker `./lib/workerd.js`. There is no build step: `lib/` is plain JavaScript with type declarations (for TypeScript 5.7 or later).

```js
import { inflateSync, gunzipSync } from 'zlibwasm';
import { deflateSync, gzipSync } from 'node:zlib'; // for something to inflate

// One stream in the middle of other data
const data = Buffer.concat([Buffer.from('HEAD'), deflateSync('hello'), Buffer.from('more')]);
const { output, consumed } = inflateSync(data, 'zlib', { offset: 4 });
console.log(new TextDecoder().decode(output));    // hello
console.log(data.toString('utf8', 4 + consumed)); // more

// A whole .gz file, which may have several members
const file = Buffer.concat([gzipSync('one '), gzipSync('two')]);
console.log(new TextDecoder().decode(gunzipSync(file, { maxOutput: 1e6 }))); // one two
```

Formats are `'zlib'` (which HTTP and `DecompressionStream` call "deflate"), `'gzip'` and `'raw'`. Everything is described in [`lib/index.d.ts`](lib/index.d.ts).

### Streams

`inflateStream(format, options)` and `gunzipStream(options)` go into `pipeThrough`. A slow reader slows the writer down; nothing piles up in between.

```js
import { inflateStream } from 'zlibwasm';
import { deflateSync } from 'node:zlib';

const body = new Blob([deflateSync('x'.repeat(1e6)), 'the next record']).stream();

const rest = [];
const inflate = inflateStream('zlib', { maxOutput: 1e7, onTrailing: (bytes) => { rest.push(bytes); } });
const count = async () => { let size = 0; for await (const chunk of inflate.readable) size += chunk.length; return size; };
const [size] = await Promise.all([count(), body.pipeTo(inflate.writable)]); // rejects if the stream is bad

console.log(size, (await inflate.result).consumed < 2000); // 1000000 true
console.log(Buffer.concat(rest).toString());               // the next record
```

Read and write at the same time, as here: output is made only when it is read, so a write waits for a reader. If nothing follows the stream, `body.pipeThrough(inflateStream('zlib'))` is all you need.

However much a chunk expands to, timers go on firing, so a time limit can stop a stream. Give it up by its readable side (`reader.cancel()`) or with `writer.abort()`. The `signal` of `pipeTo` waits for the write in progress first, and that waits for a reader; the platform's own streams do the same.

Without `onTrailing`, input after the end is an error. With it, the stream is over by the first call, so an error in `onTrailing` goes to the writer alone: use `pipeTo` as above, because `pipeThrough` drops it.

### Steps

`Inflater` is the decoder itself. Push input, take a step, use the output, and do something else in between if you like. Here it reads records, each a 4-byte length and a zlib stream, from chunks that are cut anywhere:

```js
import { Inflater, InflateError } from 'zlibwasm';
import { deflateSync } from 'node:zlib';

const record = (text) => { const head = Buffer.alloc(4); head.writeUInt32LE(text.length); return Buffer.concat([head, deflateSync(text)]); };
const file = Buffer.concat([record('first'), record('second'), record('third')]);
const chunks = Array.from({ length: Math.ceil(file.length / 7) }, (_, i) => file.subarray(i * 7, i * 7 + 7));

const inflater = new Inflater();
const feed = () => { if (!chunks.length) throw new InflateError('TRUNCATED'); inflater.push(chunks.shift()); };

while (chunks.length || inflater.unread.length) {
  while (inflater.unread.length < 4) feed();
  const [a, b, c, d] = inflater.unread;
  inflater.skip(4);
  inflater.start('zlib', { maxOutput: 1e6, expectedSize: a + b * 2 ** 8 + c * 2 ** 16 + d * 2 ** 24 });
  const parts = [];
  for (let state; state !== 'done';) {
    state = inflater.step();                  // 'more', 'input' or 'done'
    parts.push(Buffer.from(inflater.output)); // a copy: `output` is a view that the next step reuses
    if (state === 'input') feed();
  }
  console.log(Buffer.concat(parts).toString(), inflater.consumed); // first 13, second 14, third 13
}
```

(`push` copies up to 64 KiB of unread input and says how much it took. The chunks here are so small that it always takes all of them.)

### Errors

A bad stream throws an `InflateError`, and its `code` says what you can do about it:

| `code` | |
|---|---|
| `TRUNCATED` | The input ended inside the stream. |
| `CORRUPT` | No more input can help. The message has the detail. |
| `NEEDS_DICTIONARY` | A zlib stream with a preset dictionary, which is not supported. |
| `OUTPUT_LIMIT` | More output than `maxOutput`. |
| `SIZE_MISMATCH` | Not the output size you expected. |
| `TRAILING_DATA` | Input after the end, where none belongs. |

`inflateSync` and `gunzipSync` hold all output in memory, for a moment twice, so they stop at 32 MiB unless you set `maxOutput`. The memory for the first of the two copies, up to 32 MiB of it, is kept for the next call. The garbage collector may take it, but a process that is idle can hold it for as long as it is. With `expectedSize` there is only one copy, and with `gunzipSync` as well if the file has only one member.

A wrong argument, an unknown option included, is a `TypeError` or a `RangeError`, never a guess.

### Checksums

`crc32(data, seed)`, `adler32(data, seed)`, and `crc32Combine(crcA, crcB, lengthB)` for the CRC of two pieces from the CRC of each.

```js
import { crc32, crc32Combine } from 'zlibwasm';

const [a, b] = [Buffer.from('123'), Buffer.from('456789')];
console.log(crc32(Buffer.concat([a, b])).toString(16));                 // cbf43926
console.log(crc32Combine(crc32(a), crc32(b), b.length).toString(16));   // cbf43926
```

## Where it runs

Anywhere with WebAssembly SIMD, on little-endian machines, which is nearly all of them (not IBM Z). The package has two entries, and bundlers pick the right one by themselves:

- **Node, browsers, Bun, Deno**: the module is embedded as base64, so there is no file to serve. A page with a Content-Security-Policy needs `'wasm-unsafe-eval'` in its `script-src`, and a worker in that of its own script's response. The module is compiled synchronously; Chromium before mid-2023 allows that for more than 4 KB only in a worker.
- **Cloudflare Workers** (the `workerd` condition): the `.wasm` file is imported, because a Worker may not compile one while it handles a request. It needs no `nodejs_compat`. The streams need compatibility date 2022-11-30 or later, or the flag `streams_enable_constructors`.

What has been tested: Node 22 and 24, with the full suite and the fuzzers, on x64 and on an emulated ARM64; Bun 1.4 with the suite; workerd of December 2026, the open-source engine of Workers, with compatibility dates from 2022 to 2026: the suite but for what needs more of Node than that date has, the fuzzers, and thousands of requests at once; and WebKit, the engine of Safari, as WebKitGTK 2.52 on Linux, in pages and in workers, with [the page below](#how-it-is-made). What has not: Chrome, Firefox, Deno, and Cloudflare's network itself.

Three things to know in a Worker:

- **Memory.** An isolate has 128 MiB, and each inflater counts for its 192 KiB from the start. With some 650 streams open at once that is used up, and the runtime then ends every request in the isolate. A client that sends the start of a stream and falls silent keeps one open.
- **Time limits.** While the source is silent, `pipeTo` does not notice that its `signal` fires, unless the flag `typescript_implemented_streams` is set. `reader.cancel()` and `writer.abort()` always work.
- **A stream belongs to the request that made it**, as promises do there. Don't keep one for the next request. An `Inflater` belongs to nobody, and in a Durable Object both can be kept.

In a browser the streams belong into a worker if there is much to do: on a page a turn of up to some milliseconds comes between frames. WebKit cannot transfer streams to a worker, so make them there.

Instances reserve address space, as all WebAssembly memories do. Node gave out between 12,000 and 16,000 of them per process here, so don't keep one open per idle connection.

## Speed

Node 24.24.0, 2.3 GHz Xeon, MiB of output per second, zlib level 6:

| | `inflateSync` | size given | `Inflater` | Node | Node, size given |
|---|--:|--:|--:|--:|--:|
| machine code | 677 | 772 | 852 | 363 | 437 |
| machine code, gzip | 662 | 705 | 850 | 341 | 387 |
| JSON lines | 1,423 | 1,789 | 2,367 | 621 | 872 |
| text | 1,323 | 1,669 | 2,075 | 527 | 751 |
| text, Huffman codes only | 483 | 553 | 589 | 259 | 274 |
| noise | 2,602 | 3,875 | 7,472 | 2,705 | 4,338 |
| zeros | 1,882 | 2,879 | 8,063 | 1,704 | 2,492 |
| *streams of 40 to 1,040 bytes, thousands per second* | 277 | 292 | 331 | 102 | 185 |

*Size given* means `expectedSize`, which saves a copy; for Node it means one output buffer of the right size, through `chunkSize`. *`Inflater`* looks at the output and copies nothing.

On code, JSON and text this library is 1.8 to 2.5 times as fast as Node's native zlib, and on small streams 1.5 times or more. Node is ahead on noise, which deflate only stores: that is all copying, and here the data goes through WebAssembly's memory on its way. On zeros the two are close when the size is not known. For output this large much of the time goes to memory that is touched for the first time, so noise and zeros vary by a third and more from run to run. All of this is from one x86 machine; measure on yours.

The longest single step was about 0.1 ms or less for text and machine code. For streams made to be slow it was up to 0.5 ms.

All of it comes from `node bench/bench.js`; the output for both versions of Node is in [bench/results.txt](bench/results.txt). `node bench/compare.js ../other-checkout` tells whether a change made it faster, and `node bench/profile.js` writes CPU and heap profiles and a trace of every step.

## How it is made

`src/inflate.wat` is the whole decoder, and worth reading if you like this sort of thing. `tools/wat.js` is a WebAssembly text assembler in 390 lines, which turns each instruction of the source into one of the binary. There is no compiler and no optimiser, so what you review is what runs. [docs/DESIGN.md](docs/DESIGN.md) explains the layout, the invariants, and why it is built this way.

```sh
node build.js            # src/inflate.wat -> lib/
node build.js --check    # is lib/ what the source says?
node --test
```

The commands below try to break it, for as long as you like; what each does is in [docs/DESIGN.md](docs/DESIGN.md#how-it-is-tested).

```sh
node tests/fuzz.js --seconds=60 --seed=1             # against Node's zlib
node tests/fuzz.js --seconds=60 --seed=1 --python    # and Python's
node tests/fuzz.js --seconds=60 --seed=1 --bounds    # with every memory access checked
node tests/evolve.js --seconds=60 --seed=1           # led by coverage, and with a limit on the work per step
node tests/states.js --seconds=60 --seed=1           # random calls, on an inflater with a past and a new one
node tests/fuzz-streams.js --seconds=60 --seed=1     # random readers and writers of the web streams
node tests/orders.js                                 # every order of reads, writes, aborts and cancels, up to a bound
node tests/engines.js --seconds=60 --seed=1          # every compiler tier of V8; with --also=bun, of JavaScriptCore too
node tests/exhaustive.js                             # every stream of whole small worlds, against a decoder written from the RFCs
node tests/big.js                                    # streams of 9 GiB
node tests/workerd.js --workerd=path                 # the suite, or one of the fuzzers, inside a workerd that you have
node tests/workerd-requests.js --workerd=path        # a Worker under many random requests at once
node tests/branches.js --md=branches.md              # every decision, each way: which test takes it, and how often
node tests/mutate.js --sample=200 --seed=1           # tests the tests: plants bugs, one at a time
```

For a browser, serve the repository (`python3 -m http.server` will do) and open `/tests/browser.html`. It tries some 350,000 streams against the second decoder, in a worker and in part on the page itself, and takes half a minute. `xvfb-run node tests/webkit.js` does it in WebKitGTK, where that is installed.

The fuzzer writes streams bit by bit, sound and broken, and damages real ones. Each is inflated whole, in random pieces and byte by byte, and must fare as zlib says: same output, same end, and the same verdict of sound, truncated or corrupt. The two exceptions, preset dictionaries and headers that name too small a window, are [explained in the design notes](docs/DESIGN.md#agreement-with-zlib).

## License

[MIT](LICENSE). To report a vulnerability, see [SECURITY.md](SECURITY.md).
