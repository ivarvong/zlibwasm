# zlibwasm

Inflate for **zlib**, **gzip** and **raw deflate** in a hand-written WebAssembly module of **5,410 bytes**. No dependencies, and none to build it either.

It exists for what `DecompressionStream` and most wrappers around zlib don't give you:

- **The exact end of a stream.** A zlib stream does not say how long it is, and in a git pack, a PDF or your own log format something else follows it. You get the number of bytes it took up, and the rest back untouched, however the input was cut.
- **Work in bounded steps.** One step reads at most 64 KiB and makes at most 64 KiB. That takes 0.1 to 0.2 ms, and [0.7 ms](#speed) for the worst streams we could build. In between, the event loop is yours.
- **Fixed memory.** 192 KiB per inflater, whatever the stream. The memory cannot grow, and the streams make output only when somebody reads it.
- **Limits that hold.** `maxOutput` stops a decompression bomb before the first byte too many; `expectedSize` holds a stream to the size its header claims.

It only decompresses. If you are on Node and have whole buffers, use `node:zlib`: it is built in, and [as fast or faster](#speed).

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

Without `onTrailing`, input after the end is an error, as in `DecompressionStream`.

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

`inflateSync` and `gunzipSync` hold all output in memory, for a moment twice, so they stop at 32 MiB unless you set `maxOutput`. With `expectedSize` there is only one copy.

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

Anywhere with WebAssembly SIMD. The package has two entries, and bundlers pick the right one by themselves:

- **Node, browsers, Bun, Deno**: the module is embedded as base64, so there is no file to serve. A page with a Content-Security-Policy needs `'wasm-unsafe-eval'`. The module is compiled synchronously; Chromium before mid-2023 allows that for more than 4 KB only in a worker.
- **Cloudflare Workers** (the `workerd` condition): the `.wasm` file is imported, because a Worker may not compile one at run time.

What has been tested: Node 22 and 24, with the full suite and the fuzzer, and Bun 1.4 with the suite. What has not: any browser, Deno, and workerd itself, whose rules are only imitated in a test.

Instances reserve address space, as all WebAssembly memories do. Node gave out between 12,000 and 16,000 of them per process here, so don't keep one open per idle connection.

## Speed

Node 24.24.0, 2.1 GHz Xeon, MiB of output per second, zlib level 6:

| | `inflateSync` | size given | `Inflater` | Node | Node, size given |
|---|--:|--:|--:|--:|--:|
| machine code | 228 | 244 | 261 | 254 | 308 |
| JSON lines | 468 | 538 | 677 | 519 | 719 |
| text | 519 | 602 | 694 | 446 | 617 |
| text, Huffman codes only | 177 | 190 | 235 | 246 | 290 |
| noise | 1,426 | 2,149 | 4,521 | 2,307 | 3,251 |
| zeros | 1,220 | 1,807 | 6,039 | 1,228 | 2,027 |
| *streams of 40 to 1,040 bytes, thousands per second* | 154 | 163 | 213 | 105 | 145 |

*Size given* means `expectedSize`, which saves a copy; for Node it means one output buffer of the right size, through `chunkSize`. *`Inflater`* looks at the output and copies nothing.

When the size is known, Node's native zlib is ahead: up to 1.5 times as fast on code, JSON, text and zeros, 1.5 to 2 times on noise and Huffman-only data, and about level on small streams. When it is not, Node is still ahead on machine code, noise and Huffman-only data, the two are close on JSON and zeros, and this library is ahead on text and small streams. These ratios moved by a fifth or so between two machines, so measure on yours.

The longest single step was 0.1 ms for text and 0.2 ms for machine code. For streams made to be slow, all codes 15 bits long, it was 0.5 to 0.7 ms.

All of it comes from `node bench/bench.js`; the output for both versions of Node is in [bench/results.txt](bench/results.txt).

## How it is made

`src/inflate.wat` is the whole decoder, and worth reading if you like this sort of thing. `tools/wat.js` is a WebAssembly text assembler in 383 lines, which turns each instruction of the source into one of the binary. There is no compiler and no optimiser, so what you review is what runs. [docs/DESIGN.md](docs/DESIGN.md) explains the layout, the invariants, and why it is built this way.

```sh
node build.js            # src/inflate.wat -> lib/
node build.js --check    # is lib/ what the source says?
node --test
node tests/fuzz.js --seconds=60 --seed=1             # against Node's zlib
node tests/fuzz.js --seconds=60 --seed=1 --python    # and Python's
node tests/fuzz.js --seconds=60 --seed=1 --bounds    # with every memory access checked
```

The fuzzer writes streams bit by bit, sound and broken, and damages real ones. Each is inflated whole, in random pieces and byte by byte, and must fare as zlib says: same output, same end, and the same verdict of sound, truncated or corrupt.

## License

[MIT](LICENSE). To report a vulnerability, see [SECURITY.md](SECURITY.md).
