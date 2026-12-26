# zlibwasm

zlibwasm is 13 KB of WebAssembly that decompresses zlib [faster than the C zlib inside Node](#speed). It does gzip and raw deflate too, runs in Node, browsers and Cloudflare Workers, and has no dependencies.

It tells you exactly where a compressed stream ends and hands back the bytes after it, which `DecompressionStream` can't do. Each open stream uses a fixed 192 KiB of WebAssembly memory. Output past the limit you set is an error, and streams yield to the event loop as they go.

- **The exact end of a stream.** In a git pack or your own file format, one compressed stream follows another and nothing says how long each is. You get the stream's compressed length and the bytes after it, however the input was chunked.
- **Work in bounded steps.** One step reads at most 64 KiB and makes at most 64 KiB. That takes about 0.1 ms, and [0.4 ms](#speed) for the slowest streams in the benchmark. Between steps your code has control.
- **Output limits.** `maxOutput` caps the output, so a decompression bomb fails early. `expectedSize` rejects a stream that isn't exactly the size you expected.

**Use something else** if

- you are on Node with whole buffers, and `node:zlib` is fast enough: it is built in and has decades of use behind it. For zlib and raw deflate it can tell you where a stream ends, too: `zlib.inflateSync(data, { info: true }).engine.bytesWritten`;
- a server inflates many large bodies at once: `zlib.createGunzip` uses other threads, and this uses yours;
- you need to compress, or preset dictionaries: neither is here;
- every kilobyte of a web page counts: minified and gzipped, `inflateSync` alone is 11.1 KB here and 2 KB in [fflate](https://github.com/101arrowz/fflate).

It is new: the first version is from December 2026.

## Use

It is not on npm. Depend on a tag of this repository:

```json
"dependencies": { "zlibwasm": "github:ivarvong/zlibwasm#v0.3.0" }
```

Or copy `lib/` and `LICENSE`, and import `./lib/index.js`, in a Cloudflare Worker `./lib/workerd.js`. There is no build step: `lib/` is plain JavaScript (ES modules, which `require` also loads from Node 22.12 on) with type declarations for TypeScript 5.7 or later. Until 1.0 a new minor version may change the API.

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

Formats are `'zlib'` (which HTTP and `DecompressionStream` call "deflate"), `'gzip'` and `'raw'` (as in a zip file). `inflateSync` and `gunzipSync` stop at 32 MiB unless you set `maxOutput`, also when you give an `expectedSize`. Everything is described in [`lib/index.d.ts`](lib/index.d.ts).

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

Read and write at the same time, as here: output is made only when it is read, so a write waits for a reader. If nothing follows the stream, `body.pipeThrough(inflateStream('zlib', { maxOutput: 1e7 }))` is all you need. Streams have no limit of their own: without `maxOutput` a megabyte can become a gigabyte.

The work is done on your thread. All open streams together hold the event loop for up to some 4 ms at a time and then let it have its turn, so timers keep firing, however large the output and however many streams are open, and a time limit can stop a stream. In a Worker, where the clock stands still, the limit is some 2 MiB of work. If your own code keeps the event loop busy, that makes streams slower. To stop early, call `reader.cancel()` or `writer.abort()`. The `signal` of `pipeTo` first waits for the write in progress, and that waits for a reader; the platform's own streams do the same.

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

(`push` copies up to 64 KiB of unread input and says how much it took. The chunks here are so small that it always takes all of them.) `output` is the decoder's own memory, and later matches copy from it: read it, don't change it.

The same loop recovers the good part of a damaged stream, which PDF readers need. Take `output` after each step, also after one that throws:

```js
import { Inflater } from 'zlibwasm';
import { deflateSync } from 'node:zlib';

function salvage(data, format, maxOutput) {
  const inflater = new Inflater(), parts = [];
  inflater.start(format, { maxOutput });
  for (let at = 0, state, error; ;) {
    try { state = inflater.step(); } catch (e) { error = e; }
    parts.push(Buffer.from(inflater.output));
    if (error || state === 'done' || (state === 'input' && at === data.length)) return { output: Buffer.concat(parts), complete: state === 'done' && !error };
    if (state === 'input') at += inflater.push(data.subarray(at));
  }
}
const whole = deflateSync('to be continued '.repeat(1000));
const { output, complete } = salvage(whole.subarray(0, whole.length - 20), 'zlib', 1e6);
console.log(complete, output.length > 1000, output.toString('latin1', 0, 15)); // false true to be continued
```

The checksum comes last, so streams and steps give you unverified output. `inflateSync` and `gunzipSync` verify first.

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

`inflateSync` and `gunzipSync` hold all output in memory, for a moment twice, unless `expectedSize` or a .gz file with one member gives the size.

A wrong argument, an unknown option included, is a `TypeError` or a `RangeError`. An `expectedSize` above `maxOutput` is an `OUTPUT_LIMIT`.

### Checksums

`crc32(data, seed)`, `adler32(data, seed)`, and `crc32Combine(crcA, crcB, lengthB)` for the CRC of two pieces from the CRC of each.

```js
import { crc32, crc32Combine } from 'zlibwasm';

const [a, b] = [Buffer.from('123'), Buffer.from('456789')];
console.log(crc32(Buffer.concat([a, b])).toString(16));                 // cbf43926
console.log(crc32Combine(crc32(a), crc32(b), b.length).toString(16));   // cbf43926
```

## Speed

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="bench/race/results/speed-dark.svg">
  <img alt="Decompression speed in MiB of output per second on the Silesia corpus, zlib and gzip: zlibwasm 758 and 836, Node's zlib 379 and 359, Blood in WebAssembly 608 and 519" src="bench/race/results/speed-light.svg" width="600">
</picture>

How many times as fast zlibwasm is, on the 12 files of the Silesia corpus and three JSON files: the geometric mean, and the worst and the best file. Node 24, one x86 machine.

| | mean | worst | best |
|---|--:|--:|--:|
| **a zlib stream, size not known** (`inflateSync`) | | | |
| Node's zlib | 2.0 | 1.5 | 3.3 |
| Node's zlib, `chunkSize` of 1 MiB | 1.7 | 1.3 | 3.0 |
| Blood's inflate, in WebAssembly | 1.3 | 1.1 | 1.5 |
| pako | 6.6 | 4.3 | 12.5 |
| fflate, which verifies no checksum | 6.5 | 4.3 | 11.7 |
| **a zlib stream, size known** (`expectedSize`) | | | |
| Node's zlib, one buffer of that size | 1.8 | 1.0 | 2.6 |
| Blood's inflate, in WebAssembly | 1.4 | 1.2 | 1.6 |
| libdeflate, compiled to WebAssembly with 64-bit reads | 2.0 | 1.6 | 2.4 |
| **a whole .gz file** (`gunzipSync`) | | | |
| Node's zlib | 2.4 | 1.8 | 3.7 |
| Node's zlib, size given | 2.0 | 1.6 | 2.9 |
| Blood's inflate, in WebAssembly | 1.7 | 1.5 | 2.1 |
| **one web stream** (`inflateStream`) | | | |
| `DecompressionStream` | 4.0 | 2.7 | 5.5 |
| `zlib.createInflate` | 3.4 | 2.1 | 4.5 |
| `zlib.createInflate`, `chunkSize` of 1 MiB | 1.8 | 0.9 | 2.4 |

Where it isn't ahead:

- **Many large streams at once**: Node's streams use several threads. With eight at once on 4 cores they are on average about level by default, and nearly twice as fast with a `chunkSize` of 1 MiB.
- **Very compressible data**: on `citm_catalog.json` Node's zlib is about as fast if you give it one buffer of the right size, or read it as a stream with a `chunkSize` of 1 MiB. On `instruments.json`, one of the 15 other files below, it was up to 1.1 times as fast with such a buffer.
- **Blood in WebAssembly**: zlibwasm is ahead of it on all 30 files, but not on small data that is nearly constant: on 200 KB of zeros, or a bitmap in two colours, Blood is up to 1.2 times as fast, and up to 1.4 times into a buffer that is there already. On `citm_catalog.json` cut into pieces of 4 KiB the two are level. On Node 22 the lead is smaller in general: on zlib streams with the size not known 1.2 on average, and 1.07 on `webster`.
- **Stored data**, such as pictures in a .gz file: that is only copying. The two are about level, and which one is ahead changes from run to run.
- **Native libdeflate**: [libdeflate](https://github.com/ebiggers/libdeflate) called from C, writing into a buffer that is there already, is within about a quarter of `Inflater`'s speed, more or less, on 14 of the 15 files, and 2.1 times as fast on the most compressible one.
- **ARM**: not measured yet.

The biggest speedup here, looking up a match's length and distance together, comes from [Blood](https://github.com/anomalyco/blood)'s inflate.

On 15 other files, which were not used for tuning, the averages are 2.4 against Node's zlib on zlib streams, 2.6 on .gz files, and 1.3 and 1.6 against Blood in WebAssembly. [bench/race](bench/race/README.md) has every file, the versions, the method, and how to repeat it. `node bench/bench.js` is a quick look that needs nothing but Node. It also prints the longest single step: about 0.1 ms for text and machine code, and up to 0.4 ms for streams made to be slow, once the code is warm. The first steps of a process take several times as long.

## Where it runs

Tested on Node 22 and 24, Bun 1.4, workerd (the open-source engine of Cloudflare Workers, as of December 2026), and WebKitGTK 2.52 (Safari's engine). An earlier version was also tested in WebKit on an iPhone, and on ARM64 in an emulator; this version has not been yet. Never tested: Chrome, Firefox, Deno, and Cloudflare's own network.

It needs WebAssembly SIMD (Chrome 91, Firefox 89, Safari 16.4 or later) and a little-endian machine, which nearly all are (not IBM Z).

- **Node, browsers, Bun, Deno**: the module is embedded as base64, so there is no file to serve. Minified, all of it is 29 KB, or 12.8 KB gzipped. A Content-Security-Policy that restricts scripts needs `'wasm-unsafe-eval'` in its `script-src`; for a worker, that is the policy its own script came with. The module is compiled synchronously; Chrome before 115 (July 2023) allows that for more than 4 KB only in a worker. If there is much to do, use the streams in a worker: on a page, each turn can block for a few milliseconds.
- **Cloudflare Workers**: a Worker may not compile WebAssembly while it handles a request, so the package has a second entry that imports the `.wasm` file. Wrangler picks it by itself. Other bundlers need the `workerd` condition and a rule for `.wasm`, in esbuild `--conditions=workerd --loader:.wasm=copy`. It needs no `nodejs_compat`, and for the streams a compatibility date of 2022-11-30 or later.

A stream takes its 192 KiB with its first input and gives them back at its end. Its JavaScript objects are some 15 KB more. So limit how many streams strangers can keep open:

- In a Worker an isolate has 128 MiB. Some 600 open streams use that up, and then requests can fail.
- In Node, memories reserve address space: Node 22 gave out about 13,000 of them per process here, and Node 24 about 16,000.

`inflateSync` keeps memory for its next call. Without an `expectedSize` it decodes in one shared instance, whose memory grows with the output by up to 8 MiB and never shrinks. Output of up to some 20 KB never makes it grow. There is one of these per process or isolate, however many calls you make. Up to 16 idle instances of 192 KiB stay as well, and up to 24 MiB of blocks until the garbage collector takes them. With an `expectedSize` nothing grows, nor does it in streams, `Inflater` and `gunzipSync`.

Two more things to know in a Worker: a stream belongs to the request that made it, so don't use it in another; an `Inflater` can be reused. And while the source is silent, `pipeTo` does not notice that its `signal` fires, unless the flag `typescript_implemented_streams` is set; `reader.cancel()` and `writer.abort()` always work.

## Check it

`src/inflate.wat` is the whole decoder, 2,019 lines of commented WebAssembly text. `tools/wat.js`, an assembler in 391 lines, turns it into `lib/inflate.wasm` instruction for instruction, and [WABT](https://github.com/WebAssembly/wabt) makes the same bytes. [docs/DESIGN.md](docs/DESIGN.md) explains how it works, why no access leaves its region, where it differs from zlib on purpose, and what the tests do. The main ones:

```sh
node build.js --check                                # is lib/ what the source says?
node --test
node tests/fuzz.js --seconds=60 --seed=1 --python    # against Node's zlib and Python's
node tests/fuzz.js --seconds=60 --seed=1 --bounds    # with every memory access checked
node tests/fuzz-streams.js --seconds=60 --seed=1     # random readers and writers of the web streams
node tests/exhaustive.js                             # every stream of whole small worlds, against a second decoder
node tests/workerd.js --workerd=path                 # the suite inside a workerd that you have
node tests/mutate.js --sample=200 --seed=1           # plants bugs, and sees whether the tests notice
```

For a browser, serve the repository (`python3 -m http.server` will do) and open `/tests/browser.html`.

## License

[MIT](LICENSE). To report a vulnerability, see [SECURITY.md](SECURITY.md).
