# Security

This code reads untrusted input. A bug that lets a stream do more than produce its output is a security bug:

- a read or write outside the region of memory a function is meant to touch
- a step that does not end, or takes far longer than others (`node bench/bench.js` prints the longest)
- output beyond `maxOutput` or `expectedSize`
- memory of an inflater or a stream that grows with its input
- a stream, or many at once, that keep the event loop from its turn
- a verdict that differs from zlib's: another end, other output, or a damaged stream passed as sound (the two differences on purpose are in [docs/DESIGN.md](docs/DESIGN.md#agreement-with-zlib))
- data of one stream showing up in another

Please report it privately: on GitHub, under **Security**, choose **Report a vulnerability**. A stream that shows the problem is the best report there is.

A fix goes into the latest version only, with a new tag and a GitHub advisory.

Known, and not a bug:

- Streams and `Inflater` give you output before the checksum at the end of the stream has been verified. `inflateSync` and `gunzipSync` don't.
- Streams and `Inflater` have no output limit unless you set `maxOutput`.
- `inflateSync` without an `expectedSize` keeps up to 8 MiB for the life of the process, in total and not per call, and more that the garbage collector may take: [README](README.md#where-it-runs). No later caller sees what is in it.
- `Inflater.output` is the decoder's own memory. Whoever writes to it changes what comes later.
- A stream that has had input holds 192 KiB until it ends. Some 600 of them fill an isolate of Cloudflare Workers, and a Node process gets some 13,000 to 16,000, depending on the version. Limit how many streams strangers can keep open.
