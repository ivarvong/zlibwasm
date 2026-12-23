# Security

This code reads untrusted input. A bug that lets a stream do more than produce its output is a security bug:

- a read or write outside the region of memory a function is meant to touch
- a step that does not end, or takes far longer than others (`node bench/bench.js` prints the longest)
- output beyond `maxOutput` or `expectedSize`
- memory that grows with the stream
- a verdict that differs from zlib's: another end, other output, or a damaged stream passed as sound (the two differences on purpose are in [docs/DESIGN.md](docs/DESIGN.md#agreement-with-zlib))
- data of one stream showing up in another

Please report it privately: on GitHub, under **Security**, choose **Report a vulnerability**. A stream that shows the problem is the best report there is.

Fixes go into the latest version only.
