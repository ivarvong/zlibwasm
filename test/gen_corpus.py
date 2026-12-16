#!/usr/bin/env python3
"""Generate the synthetic inflate corpus with Python's zlib (zlib-ng) as the
reference.  Output: a binary file of records
   u8 format (0 zlib, 1 raw, 2 gzip) | u8 ref_status (0 ok, 1 truncated, 2 error) | u32 consumed |
   u16 namelen | name | u32 clen | cdata | u32 ulen | udata
For ok cases cdata has trailing garbage appended; `consumed` is what the
reference consumed (must equal the stream length)."""
import sys, zlib, struct, random, os

out = open(sys.argv[1], 'wb')
src_dir = sys.argv[2]
count = 0

def ref(data, raw):
    d = zlib.decompressobj((15, -15, 31)[raw])
    try:
        o = d.decompress(data)
    except zlib.error:
        return 2, 0, b''
    if not d.eof:
        return 1, 0, o
    return 0, len(data) - len(d.unused_data), o

def emit(name, raw, cdata, expect_plain=None):
    global count
    st, consumed, plain = ref(cdata, raw)
    if expect_plain is not None:
        assert st == 0 and plain == expect_plain, name
    nb = name.encode()
    out.write(struct.pack('<BBIH', raw, st, consumed, len(nb)) + nb)
    out.write(struct.pack('<I', len(cdata)) + cdata)
    out.write(struct.pack('<I', len(plain)) + plain)
    count += 1

def comp(data, level, strategy, mem, wbits, raw):
    c = zlib.compressobj(level, zlib.DEFLATED, -wbits if raw else wbits, mem, strategy)
    return c.compress(data) + c.flush()

rnd = random.Random(12345)
GARBAGE = bytes(rnd.getrandbits(8) for _ in range(13))
text = b''.join(open(os.path.join(src_dir, f), 'rb').read() for f in sorted(os.listdir(src_dir)))
rand64k = rnd.randbytes(65536)
block32k = rnd.randbytes(32768)
inputs = {
    'empty': b'',
    'one': b'x',
    'two': b'ab',
    'text': text,
    'text_small': text[:1500],
    'zeros_1m': bytes(1 << 20),                         # length-258 runs, distance 1
    'abc_rep': b'abc' * 50000,
    'random_200k': rnd.randbytes(200000),              # incompressible
    'maxdist': block32k + block32k + block32k[:1000] + block32k,   # distance 32768 matches
    'maxdist_1': b'Q' + block32k[1:] + b'Q' + block32k[1:],
    'runs258': b''.join(bytes([i & 255]) * 258 + rnd.randbytes(3) for i in range(2000)),
    'mixed': b''.join((text[i * 997 % len(text):][:rnd.randrange(1, 4000)] if i & 1 else rnd.randbytes(rnd.randrange(1, 300))) for i in range(600)),
    'small_alphabet': bytes(rnd.choice(b'ACGT') for _ in range(300000)),
    'skewed': bytes(min(255, int(rnd.expovariate(0.08))) for _ in range(300000)),   # long Huffman codes
}
strategies = {'default': zlib.Z_DEFAULT_STRATEGY, 'filtered': zlib.Z_FILTERED, 'huffman': zlib.Z_HUFFMAN_ONLY,
              'rle': zlib.Z_RLE, 'fixed': zlib.Z_FIXED}
small = {'empty', 'one', 'two', 'text_small'}
for name, data in inputs.items():
    for sname, strat in strategies.items():
        for level in range(10):
            # full memLevel/windowBits product on the small and text inputs, a reduced one elsewhere
            if name in small or name == 'text':
                combos = [(m, w) for m in (1, 8, 9) for w in (9, 10, 11, 12, 13, 14, 15)]
            else:
                combos = [(8, 15), (1, 9), (9, 12)]
            for mem, wbits in combos:
                for raw in (0, 1):
                    c = comp(data, level, strat, mem, wbits, raw)
                    emit(f'{name}/L{level}/{sname}/m{mem}/w{wbits}/{"raw" if raw else "zlib"}', raw, c + GARBAGE, data)

# gzip (RFC 1952) through zlib's own gzip wrapper
for name, data in inputs.items():
    for level in (1, 6, 9):
        c = zlib.compressobj(level, zlib.DEFLATED, 31)
        emit(f'{name}/L{level}/gzip', 2, c.compress(data) + c.flush() + GARBAGE, data)

# multi-block streams: sync/full flushes between pieces, mixed with level changes
for raw in (0, 1):
    for trial in range(40):
        c = zlib.compressobj(rnd.randrange(0, 10), zlib.DEFLATED, -15 if raw else 15)
        parts, plain = [], []
        for i in range(rnd.randrange(2, 30)):
            piece = rnd.choice([text[rnd.randrange(len(text)):][:rnd.randrange(0, 5000)], rnd.randbytes(rnd.randrange(0, 2000)), bytes(rnd.randrange(0, 70000))])
            plain.append(piece)
            parts.append(c.compress(piece))
            parts.append(c.flush(rnd.choice([zlib.Z_SYNC_FLUSH, zlib.Z_FULL_FLUSH, zlib.Z_NO_FLUSH, zlib.Z_BLOCK, zlib.Z_PARTIAL_FLUSH])))
        parts.append(c.flush())
        emit(f'multiblock/{trial}/{"raw" if raw else "zlib"}', raw, b''.join(parts) + GARBAGE, b''.join(plain))

# large stream (many window slides)
big = (text * 40)[:6 << 20] + rnd.randbytes(1 << 20) + bytes(1 << 20)
for level in (1, 6, 9):
    emit(f'big8m/L{level}', 0, comp(big, level, zlib.Z_DEFAULT_STRATEGY, 8, 15, 0) + GARBAGE, big)

# ---- hand-assembled streams (bit writer) --------------------------------
class BW:
    def __init__(self): self.acc = 0; self.n = 0; self.out = bytearray()
    def bits(self, v, n):           # LSB first
        self.acc |= v << self.n; self.n += n
        while self.n >= 8: self.out.append(self.acc & 255); self.acc >>= 8; self.n -= 8
    def code(self, c, n):           # Huffman code, MSB first
        for i in range(n - 1, -1, -1): self.bits((c >> i) & 1, 1)
    def align(self):
        if self.n: self.out.append(self.acc & 255); self.acc = 0; self.n = 0
    def raw(self, b): self.align(); self.out += b
    def done(self): self.align(); return bytes(self.out)

def stored(bw, data, final, bad=False):
    bw.bits(final, 1); bw.bits(0, 2); bw.align()
    n = len(data)
    bw.raw(struct.pack('<HH', n, (n ^ 0xffff) ^ (1 if bad else 0)) + data)

def zwrap(deflate, plain, bad_adler=False):
    a = zlib.adler32(plain) ^ (1 if bad_adler else 0)
    return b'\x78\x9c' + deflate + struct.pack('>I', a)

# stored blocks of length 0 and 65535, chained
bw = BW(); d65535 = rnd.randbytes(65535)
stored(bw, b'', 0); stored(bw, d65535, 0); stored(bw, b'', 0); stored(bw, b'tail', 0); stored(bw, b'', 1)
s = bw.done(); plain = d65535 + b'tail'
emit('hand/stored_0_65535/raw', 1, s + GARBAGE, plain)
emit('hand/stored_0_65535/zlib', 0, zwrap(s, plain) + GARBAGE, plain)
emit('hand/stored_bad_adler', 0, zwrap(s, plain, True) + GARBAGE)
bw = BW(); stored(bw, b'abc', 1, bad=True); emit('hand/stored_bad_nlen', 1, bw.done() + GARBAGE)
bw = BW(); stored(bw, b'', 1); emit('hand/stored_empty_final/raw', 1, bw.done() + GARBAGE, b'')
# stored block starting at every bit offset (fixed-block literals before it)
for pre in range(0, 9):
    bw = BW(); bw.bits(0, 1); bw.bits(1, 2)
    for i in range(pre): bw.code(0x30 + 65, 8)       # literal 'A' in the fixed code
    bw.code(0, 7)                                      # end of block
    stored(bw, b'xyz', 1)
    emit(f'hand/stored_after_{pre}_lits', 1, bw.done() + GARBAGE, b'A' * pre + b'xyz')
# reserved block type
bw = BW(); bw.bits(1, 1); bw.bits(3, 2); bw.bits(0, 13); emit('hand/btype3', 1, bw.done() + GARBAGE)
# fixed block: invalid literal/length symbols 286/287 and distance symbols 30/31
for sym in (286, 287):
    bw = BW(); bw.bits(1, 1); bw.bits(1, 2); bw.code(0xC0 + sym - 280, 8); bw.code(0, 7); emit(f'hand/fixed_lit{sym}', 1, bw.done() + GARBAGE)
for dsym in (0, 29, 30, 31):
    bw = BW(); bw.bits(1, 1); bw.bits(1, 2)
    for i in range(40): bw.code(0x30 + 66, 8)
    bw.code(1, 7); bw.code(dsym, 5)                   # length 3, distance symbol
    if dsym == 29: bw.bits(0, 13)
    bw.code(0, 7); emit(f'hand/fixed_dist{dsym}', 1, bw.done() + GARBAGE)
# distance too far back by exactly one, and exactly at the limit
for n, dist_ok in ((1, True), (1, False), (4, True), (4, False)):
    bw = BW(); bw.bits(1, 1); bw.bits(1, 2)
    for i in range(n): bw.code(0x30 + 67, 8)
    d = n if dist_ok else n + 1                        # distances 1..4 are symbols 0..3 with no extra bits
    bw.code(1, 7); bw.code(d - 1, 5); bw.code(0, 7)
    emit(f'hand/dist_{"at" if dist_ok else "past"}_limit_{n}', 1, bw.done() + GARBAGE)

def dyn_block(bw, final, litlens, distlens, body, hclen_trim=True):
    """Write a dynamic block header with the given code lengths (plain,
    no run-length symbols) and call body(bw, lcodes, dcodes)."""
    def canon(lens):
        codes, code = {}, 0
        for l in range(1, 16):
            for s, sl in enumerate(lens):
                if sl == l: codes[s] = (code, l); code += 1
            code <<= 1
        return codes
    nlen, ndist = len(litlens), len(distlens)
    bw.bits(final, 1); bw.bits(2, 2); bw.bits(nlen - 257, 5); bw.bits(ndist - 1, 5)
    # code-length code: give every symbol 0..15 a 4-bit code (complete: 16 codes of 4 bits)
    order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
    cl = [4] * 16 + [0, 0, 0]
    bw.bits(19 - 4, 4)
    for s in order: bw.bits(cl[s], 3)
    clcodes = canon(cl)
    for l in list(litlens) + list(distlens): bw.code(*clcodes[l])
    body(bw, canon(litlens), canon(distlens))

def lit_tree(used):
    """A complete literal/length code over the symbols in `used` (count must be a power of two)."""
    n = len(used); bits = n.bit_length() - 1; assert 1 << bits == n
    lens = [0] * 286
    for s in used: lens[s] = bits
    return lens

# zlib special cases for the distance code
used = [65, 66, 67, 256, 257, 258, 259, 260]           # 8 symbols of 3 bits
def body_single(bw, lc, dc):
    for s in (65, 66, 67, 65): bw.code(*lc[s])
    bw.code(*lc[257]); bw.code(*dc[0])                 # length 3, distance 1
    bw.code(*lc[256])
bw = BW(); dyn_block(bw, 1, lit_tree(used), [1], body_single)
emit('hand/single_dist_code', 1, bw.done() + GARBAGE, b'ABCAAAA')
def body_single_bad(bw, lc, dc):
    for s in (65, 66): bw.code(*lc[s])
    bw.code(*lc[257]); bw.bits(1, 1)                   # the unused 1-bit distance code
    bw.code(*lc[256])
bw = BW(); dyn_block(bw, 1, lit_tree(used), [1], body_single_bad)
emit('hand/single_dist_code_unused_half', 1, bw.done() + GARBAGE)
def body_nodist(bw, lc, dc):
    for s in (65, 66, 67): bw.code(*lc[s])
    bw.code(*lc[256])
bw = BW(); dyn_block(bw, 1, lit_tree(used), [0], body_nodist)
emit('hand/no_dist_codes_literals_only', 1, bw.done() + GARBAGE, b'ABC')
def body_nodist_bad(bw, lc, dc):
    bw.code(*lc[65]); bw.code(*lc[257]); bw.bits(0, 1); bw.code(*lc[256])
bw = BW(); dyn_block(bw, 1, lit_tree(used), [0], body_nodist_bad)
emit('hand/no_dist_codes_but_match', 1, bw.done() + GARBAGE)
bw = BW(); dyn_block(bw, 1, lit_tree(used), [1, 1], body_single)     # complete 2-code distance set
emit('hand/two_dist_codes', 1, bw.done() + GARBAGE, b'ABCAAAA')
for dl, nm in (([2], 'single_dist_len2'), ([1, 1, 1], 'dist_oversubscribed'), ([2, 2, 2], 'dist_incomplete'), ([1, 2], 'dist_incomplete_12')):
    bw = BW(); dyn_block(bw, 1, lit_tree(used), dl, body_nodist)
    emit('hand/' + nm, 1, bw.done() + GARBAGE)
# literal/length set problems
l = lit_tree(used); l[256] = 0
bw = BW(); dyn_block(bw, 1, l, [1, 1], lambda *a: None); emit('hand/no_eob', 1, bw.done() + GARBAGE)
l = [0] * 257; l[256] = 1
bw = BW(); dyn_block(bw, 1, l, [1, 1], lambda bw, lc, dc: bw.code(*lc[256])); emit('hand/litlen_single_eob', 1, bw.done() + GARBAGE)
bw = BW(); dyn_block(bw, 1, l, [1, 1], lambda bw, lc, dc: bw.bits(1, 1)); emit('hand/litlen_single_eob_other_half', 1, bw.done() + GARBAGE)
l = lit_tree(used); l[70] = 3
bw = BW(); dyn_block(bw, 1, l, [1, 1], body_nodist); emit('hand/litlen_oversubscribed', 1, bw.done() + GARBAGE)
l = lit_tree(used); l[65] = 0
bw = BW(); dyn_block(bw, 1, l, [1, 1], lambda bw, lc, dc: bw.code(*lc[256])); emit('hand/litlen_incomplete', 1, bw.done() + GARBAGE)
# 15-bit codes: 2 symbols at each of lengths 2..14 would oversubscribe; use a skewed complete tree
l = [0] * 286
chain = [65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 256, 257]
for i, s in enumerate(chain[:-2]): l[s] = i + 1        # lengths 1..14
l[256] = 15; l[257] = 15
def body_long(bw, lc, dc):
    for s in chain[:-2] * 3: bw.code(*lc[s])
    bw.code(*lc[257]); bw.code(*dc[0]); bw.code(*lc[256])
bw = BW(); dyn_block(bw, 1, l, [1, 1], body_long)
emit('hand/15bit_codes', 1, bw.done() + GARBAGE, bytes(chain[:-2] * 3) + bytes([78]) * 3)
# HLIT / HDIST out of range
for nl, nd, nm in ((287, 1, 'hlit287'), (288, 1, 'hlit288'), (257, 31, 'hdist31'), (257, 32, 'hdist32')):
    bw = BW(); bw.bits(1, 1); bw.bits(2, 2); bw.bits(nl - 257, 5); bw.bits(nd - 1, 5); bw.bits(0, 4); bw.bits(0, 64)
    emit('hand/' + nm, 1, bw.done() + GARBAGE)
# code-length-code problems: empty, incomplete, oversubscribed, repeat at start, repeat overflow
def clhdr(cl_lens_by_sym, tail_bits):
    order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
    bw = BW(); bw.bits(1, 1); bw.bits(2, 2); bw.bits(0, 5); bw.bits(0, 5); bw.bits(15, 4)
    for s in order: bw.bits(cl_lens_by_sym.get(s, 0), 3)
    for v, n in tail_bits: bw.bits(v, n)
    bw.bits(0, 64)
    return bw.done()
emit('hand/cl_empty', 1, clhdr({}, []) + bytes(64))
emit('hand/cl_incomplete', 1, clhdr({0: 2, 1: 2, 2: 2}, []) + GARBAGE)
emit('hand/cl_single', 1, clhdr({0: 1}, []) + bytes(64))
emit('hand/cl_oversubscribed', 1, clhdr({0: 1, 1: 1, 2: 1}, []) + GARBAGE)
# (kept from the first version of the corpus: with canonical codes the lower symbol gets code 0, so
# these two start with symbol 1, not with a repeat; they are ordinary differential cases)
emit('hand/cl_two_codes_a', 1, clhdr({16: 1, 1: 1}, [(0, 1), (0, 2)]) + GARBAGE)
emit('hand/cl_two_codes_b', 1, clhdr({18: 1, 1: 1}, [(0, 1), (127, 7), (0, 1), (127, 7), (0, 1), (127, 7)]) + GARBAGE)
# invalid bit length repeat (kernel code -7).  Code-length code {1: 1 bit, 16/17/18: 1 bit}: symbol 1 is
# code 0 and the repeat symbol is code 1.  HLIT = 257, HDIST = 1, so 258 lengths are expected.
emit('hand/repeat16_at_start', 1, clhdr({16: 1, 1: 1}, [(1, 1), (0, 2)]) + GARBAGE)                     # repeat with no previous length
emit('hand/repeat16_at_start_max', 1, clhdr({16: 1, 1: 1}, [(1, 1), (3, 2)]) + GARBAGE)
emit('hand/repeat16_overflow', 1, clhdr({16: 1, 1: 1}, [(0, 1)] + [(1, 1), (3, 2)] * 43) + GARBAGE)       # 1 + 43*6 = 259 > 258
emit('hand/repeat16_overflow_by_one', 1, clhdr({16: 1, 1: 1}, [(0, 1)] + [(1, 1), (3, 2)] * 42 + [(0, 1)] * 3 + [(1, 1), (0, 2)]) + GARBAGE)   # 256 + 3 = 259
emit('hand/repeat17_overflow', 1, clhdr({17: 1, 1: 1}, [(1, 1), (7, 3)] * 26) + GARBAGE)                  # 26*10 = 260 > 258
emit('hand/repeat18_overflow', 1, clhdr({18: 1, 1: 1}, [(1, 1), (127, 7), (1, 1), (127, 7)]) + GARBAGE)   # 138 + 138 > 258
emit('hand/repeat18_overflow_by_one', 1, clhdr({18: 1, 1: 1}, [(1, 1), (127, 7), (1, 1), (110, 7)]) + GARBAGE)  # 138 + 121 = 259
# the same shapes that stop exactly at 258 lengths are not repeat errors (they fail later for other reasons)
emit('hand/repeat18_exact', 1, clhdr({18: 1, 1: 1}, [(1, 1), (127, 7), (1, 1), (109, 7)]) + GARBAGE)
emit('hand/repeat16_exact', 1, clhdr({16: 1, 1: 1}, [(0, 1)] + [(1, 1), (3, 2)] * 42 + [(0, 1)] * 5) + GARBAGE)
# zlib header problems
good = zlib.compress(b'hello world')
for hdr, nm in ((b'\x78\x9d', 'fcheck'), (b'\x79\x9c', 'method9'), (b'\x88\x1c', 'window64k'), (b'\x78\xbb', 'fdict'), (b'\x08\x1d', 'window256_ok'), (b'\x78\x01', 'level0_ok'), (b'\x78\xda', 'level9_ok')):
    emit('hand/zhdr_' + nm, 0, hdr + good[2:] + GARBAGE)
# ---- hand-assembled gzip members ----------------------------------------
def gz_member(plain, flg=0, extra=None, fname=None, comment=None, hcrc=False, bad_hcrc=False, bad_crc=False, bad_len=False, magic=b'\x1f\x8b', cm=8):
    if extra is not None: flg |= 4
    if fname is not None: flg |= 8
    if comment is not None: flg |= 16
    if hcrc: flg |= 2
    h = magic + bytes([cm, flg]) + struct.pack('<IBB', 0x5f5e100, 2, 255)
    if extra is not None: h += struct.pack('<H', len(extra)) + extra
    if fname is not None: h += fname + b'\0'
    if comment is not None: h += comment + b'\0'
    if hcrc: h += struct.pack('<H', (zlib.crc32(h) & 0xffff) ^ (1 if bad_hcrc else 0))
    c = zlib.compressobj(6, zlib.DEFLATED, -15)
    body = c.compress(plain) + c.flush()
    return h + body + struct.pack('<II', zlib.crc32(plain) ^ (1 if bad_crc else 0), (len(plain) + (1 if bad_len else 0)) & 0xffffffff)
gp = text[:5000]
emit('hand/gzip_plain', 2, gz_member(gp) + GARBAGE, gp)
emit('hand/gzip_ftext', 2, gz_member(gp, flg=1) + GARBAGE, gp)
emit('hand/gzip_fname', 2, gz_member(gp, fname=b'file.txt') + GARBAGE, gp)
emit('hand/gzip_fcomment', 2, gz_member(gp, comment=b'a comment') + GARBAGE, gp)
emit('hand/gzip_fextra', 2, gz_member(gp, extra=b'AB\x04\x00data') + GARBAGE, gp)
emit('hand/gzip_fextra_empty', 2, gz_member(gp, extra=b'') + GARBAGE, gp)
emit('hand/gzip_fextra_64k', 2, gz_member(gp, extra=rnd.randbytes(65535)) + GARBAGE, gp)
emit('hand/gzip_fhcrc', 2, gz_member(gp, hcrc=True) + GARBAGE, gp)
emit('hand/gzip_all', 2, gz_member(gp, flg=1, extra=b'xy\x01\x00z', fname=b'n', comment=b'', hcrc=True) + GARBAGE, gp)
emit('hand/gzip_all_bad_hcrc', 2, gz_member(gp, extra=b'xy\x01\x00z', fname=b'n', comment=b'c', hcrc=True, bad_hcrc=True) + GARBAGE)
emit('hand/gzip_bad_crc', 2, gz_member(gp, bad_crc=True) + GARBAGE)
emit('hand/gzip_bad_isize', 2, gz_member(gp, bad_len=True) + GARBAGE)
emit('hand/gzip_bad_magic', 2, gz_member(gp, magic=b'\x1f\x8c') + GARBAGE)
emit('hand/gzip_bad_method', 2, gz_member(gp, cm=7) + GARBAGE)
for bit in (0x20, 0x40, 0x80):
    emit(f'hand/gzip_reserved_flag_{bit:02x}', 2, gz_member(gp, flg=bit) + GARBAGE)
emit('hand/gzip_empty', 2, gz_member(b'') + GARBAGE, b'')
emit('hand/gzip_two_members', 2, gz_member(gp) + gz_member(b'second member'), gp)       # stops after the first member
emit('hand/gzip_zlib_data_as_gzip', 2, zlib.compress(gp) + GARBAGE)
emit('hand/zlib_gzip_data_as_zlib', 0, gz_member(gp) + GARBAGE)
g = gz_member(text[:300], extra=b'ab\x02\x00cd', fname=b'name', comment=b'cmt', hcrc=True)
for cut in range(len(g)):
    emit(f'trunc/gzip/{cut}', 2, g[:cut])

# every truncation of a small stream, zlib and raw
small_text = text[:300]
for raw in (0, 1):
    c = comp(small_text, 9, zlib.Z_DEFAULT_STRATEGY, 8, 15, raw)
    for cut in range(len(c)):
        emit(f'trunc/{"raw" if raw else "zlib"}/{cut}', raw, c[:cut])
out.close()
print(count, 'cases')
