#!/usr/bin/env python3
"""Check a fuzz log written by test/fuzz.mjs against Python's zlib (zlib-ng):
the kernel must accept exactly the inputs zlib-ng accepts, with the same
output (length + Adler-32) and the same number of consumed bytes."""
import sys, zlib, struct
n = acc = trunc = rej = bad = kind = 0
fmt = [0, 0, 0]
kinds = {}
for path in sys.argv[1:]:
    data = open(path, 'rb').read(); pos = 0
    while pos < len(data):
        raw, rc, consumed, outlen, adler, ilen = struct.unpack_from('<BbIIII', data, pos); pos += 18
        inp = data[pos:pos + ilen]; pos += ilen; n += 1; fmt[raw] += 1
        d = zlib.decompressobj((15, -15, 31)[raw])
        try:
            out = d.decompress(inp)
            st = 0 if d.eof else 1
        except zlib.error:
            st = 2
        if st == 0:
            acc += 1
            if rc != 0 or consumed != ilen - len(d.unused_data) or outlen != len(out) or adler != zlib.adler32(out):
                bad += 1
                if bad <= 10: print('MISMATCH (python accepts):', raw, rc, consumed, ilen - len(d.unused_data), outlen, len(out), inp.hex()[:300])
        else:
            if st == 1: trunc += 1
            else: rej += 1
            if rc == 0:
                bad += 1
                if bad <= 10: print('MISMATCH (python rejects, kernel accepts):', raw, inp.hex()[:300])
            elif (st == 1) != (rc == 1):
                kind += 1
                key = f"{('zlib', 'raw', 'gzip')[raw]}: python {'truncated' if st == 1 else 'error'}, kernel {rc}"
                kinds[key] = kinds.get(key, 0) + 1
print(f"{'FAIL' if bad else 'PASS'} python zlib-ng check: {n} cases (zlib {fmt[0]}, raw {fmt[1]}, gzip {fmt[2]}), {acc} accepted, {trunc} truncated, {rej} rejected, {bad} mismatches, {kind} reject-kind differences (truncated vs error)")
if kinds: print('  reject-kind differences by class: ' + '; '.join(f'{v} x {k}' for k, v in sorted(kinds.items(), key=lambda kv: -kv[1])))
sys.exit(1 if bad else 0)
