# The race

zlibwasm against other inflate implementations, on files that anybody can get: the 12 files of the [Silesia corpus](https://github.com/MiloszKrajewski/SilesiaCorpus), and the three JSON files of [nativejson-benchmark](https://github.com/miloyip/nativejson-benchmark). Some of them were also used to tune zlibwasm, so there are [15 more](#15-files-not-used-for-tuning) that were not.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="results/files-dark.svg">
  <img alt="How many times as fast zlibwasm is as Node's zlib and as Blood in WebAssembly, for each of the 15 files" src="results/files-light.svg">
</picture>

The full tables, for every file and contender, are in [results/](results/).

## Method

- Every file is compressed with Node's zlib at level 6. Each contender decompresses it once and has to return the right bytes, or, where the output is not kept, the right number of them; then the clock runs.
- All contenders take turns in one process, in a new order each round, and the garbage is collected before each turn, so that nobody pays for somebody else's. A turn makes at least 16 MiB of output, so small files are decompressed several times in it. A figure is the best of the rounds in a process, and the median over the processes; the first line of each results file says how many. The means are geometric. A small lead on a single file can flip from one process to the next: `--each` prints the ratio for every process, and `results/closest-node22.txt` has the files where Blood in WebAssembly comes closest.
- **Size not known**: the call that somebody would make who has only the compressed bytes. **Size known**: one buffer of the right size from the start, in the way each library offers. **Into a buffer that is there already**: no memory is allocated. zlibwasm copies each step into one large buffer; the others make their output in WebAssembly's memory, where it stays.
- A .gz file says its size at the end. zlibwasm, Blood and fflate allocate by that. Node doesn't, so there is a row for Node with the size given as well.
- zlibwasm's output limit is raised, because one file is larger than its default of 32 MiB. Everything else is as it comes, unless a row says otherwise.
- Everything verifies its checksum, except fflate and `@gmod/inflate`, which don't.

## What could be unfair

- **To Node**: `chunkSize` is 16 KiB by default, and larger chunks are faster. Both are in the tables, for whole buffers and for streams. Node's streams use several threads (the machine has 4 cores), so there is a table with eight streams at once as well. Node's zlib is Chromium's, with SIMD.
- **To Blood**: `blood/zrace.blood` is a thin wrapper around its `std.compress`. For zlib streams it keeps tables and buffers from call to call, and with the size known it gives the spare room behind the output that Blood's fastest loop asks for. Both libraries keep the memory they have grown to for the next call: zlibwasm up to 8 MiB, and up to 24 MiB of blocks that the garbage collector may take; Blood as much as its largest call needed. For .gz files it calls Blood's one-shot function, which takes the kept buffer, but no tables and no size. The lead is larger there probably because of the CRC-32, for which Blood uses tables in WebAssembly and zlibwasm SIMD. The compiler is release 0.0.23 with its default settings; the WebAssembly is built with SIMD. `results/` also has Blood's unreleased code of December 25, commit f39907b. Blood compiled to native code is not in these tables.
- **To libdeflate**: in WebAssembly it takes a 32-bit bit buffer, because pointers have 32 bits there. "libdeflate 64-bit" is a build where we changed that one type. It was not written for WebAssembly, and it has no streaming. Native libdeflate and zlib-ng are in `results/native.txt`: compare them with "into a buffer that is there already", which is what they do. They are the best of five processes, not the median.
- **To everybody else**: one virtual x86 machine. Nothing here was measured on ARM or in a browser.

## 15 files not used for tuning

Whoever tunes on the files of a benchmark can end up good at those files alone. So here are 15 others, picked before an earlier round of tuning. No version was tuned on them, though they have been raced several times since: 9 JSON files of [simdjson-data](https://github.com/simdjson/simdjson-data), and a web page, a list of URLs, two long texts, a protocol buffer and a chess table of [snappy's tests](https://github.com/google/snappy/tree/main/testdata). They are in `results/held-back-node22.txt` and `-node24.txt`, and `--held-back` races them.

`results/pieces-node24.txt` has the first 8 MiB of six files in pieces of 1, 4, 16 and 64 KiB, each compressed by itself. `results/nearly-constant-node22.txt` has made-up data that `corpus.js` doesn't make, where Blood is ahead in part: 200 KB, 1 MB and 20 MB of zeros, a bitmap of 640 × 480 bytes with a disc in a second colour, and 20,000 lines of similar JSON, in that order.

## Again

The tables were made with `--rounds=3 --processes=5`, those for streams and pieces with 3 processes.

```sh
node bench/race/corpus.js corpus                   # 227 MB, checked by SHA-256
node bench/race/race.js --corpus=corpus            # against Node's own zlib: needs nothing else
node bench/race/race.js --corpus=corpus --held-back # the 15 other files
node bench/race/race.js --corpus=corpus --streams  # web and Node streams
node bench/race/race.js --corpus=corpus --piece=4096   # the first 8 MiB of each file in pieces
```

The other libraries go into `libs/`, which git ignores, and `--libs=libs` finds them there. From the root of the repository:

```sh
npm install --prefix libs pako@3.0.3 fflate@0.8.4 @gmod/inflate@1.0.0

wasm="--target=wasm32 -O3 -msimd128 -mbulk-memory -nostdlib -ffreestanding -Wl,--no-entry -Wl,-z,stack-size=65536 -Wl,--strip-all"
git clone https://github.com/ebiggers/libdeflate   # 01c8a30, version 1.27
libdeflate() { (cd libdeflate/lib && clang $wasm -DLIBDEFLATE -DFREESTANDING -I.. ../../bench/race/wasm.c deflate_decompress.c zlib_decompress.c adler32.c crc32.c utils.c -o "../../libs/$1.wasm"); }
libdeflate libdeflate
sed -i 's/^typedef size_t machine_word_t;/typedef u64 machine_word_t;/' libdeflate/common_defs.h && libdeflate 'libdeflate 64-bit'
git clone https://github.com/madler/zlib           # 3a4e515
(cd zlib && clang $wasm -DZ_SOLO -DNO_GZIP -I. ../bench/race/wasm.c inflate.c inftrees.c inffast.c adler32.c crc32.c zutil.c -o ../libs/zlib.wasm)

cp -r bench/race/blood zrace                       # needs Blood 0.0.23, https://github.com/anomalyco/blood
(cd zrace && blood build zrace -o "../libs/blood 0.0.23.wasm" --emit cdylib --target wasm32-unknown-unknown)
```

The Blood module that raced has the SHA-256 `6bd9f1c9ae382d96e9d2880ca20639530ce535b85f696ee7e70f2a40308af98a`. `native.c` measures native libdeflate and zlib-ng on the streams that `race.js --save=DIR` writes; its first lines say how.
