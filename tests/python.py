"""The second judge of tests/fuzz.js: checks each stream's verdict, end and output against Python's zlib."""
import struct, sys, zlib

DONE, TRUNCATED, CORRUPT = range(3)
WINDOW = (15, 31, -15)  # zlib, gzip, raw


def judge(data, form):
    d = zlib.decompressobj(WINDOW[form])
    try:
        out = d.decompress(data)
    except zlib.error:
        return CORRUPT, 0, 0
    if not d.eof:
        return TRUNCATED, 0, 0
    return DONE, len(data) - len(d.unused_data), zlib.crc32(out)


count = 0
while head := sys.stdin.buffer.read(14):
    form, *claim, size = struct.unpack('<BBIII', head)
    data = sys.stdin.buffer.read(size)
    verdict = judge(data, form)
    if verdict != tuple(claim):
        sys.exit(f'stream {count}: Python says {verdict}, the fuzzer {claim}: {data.hex()[:2000]}')
    count += 1
print(f'{count} streams, no difference from Python zlib {zlib.ZLIB_RUNTIME_VERSION}')
