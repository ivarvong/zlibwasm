;; zlibwasm: a streaming inflater for zlib (RFC 1950), raw deflate (RFC 1951)
;; and gzip (RFC 1952).
;;
;; This file is the module. tools/wat.js assembles it instruction for
;; instruction; no compiler or optimiser runs. The one extension to standard
;; WAT is named constants: (@const NAME expr), then NAME, or a sum or product
;; of names such as WB+WHIST, wherever an integer may stand.
;; `node build.js --wat` prints the file with the names replaced, which is
;; standard WAT that any other assembler accepts.
;;
;; How it is put together
;;   1. constants: memory layout, table entries, states, results
;;   2. input region: begin, commit, skip
;;   3. checksums: CRC-32 and Adler-32
;;   4. Huffman tables: build, join, decode
;;   5. the decoder: lengths and the fast loop, and step, one bounded piece of
;;      work per call
;;
;; ==== 1. constants ========================================================
;;
;; One linear memory of 3 pages. Only $grow makes it larger. Offsets are in bytes.
(@const PAGES     3)
(@const MOST      131)       ;; after $grow: 8 MiB more

;; Literal and length codes of up to LROOT bits, and distance codes of up to
;; DROOT, are decoded with one lookup, longer ones with two. A table that $join has
;; gone over may be indexed with LWIDE bits. So the second level begins behind
;; 2^LWIDE entries.
(@const LROOT     11)
(@const LWIDE     12)
(@const LFIRST    4096)
(@const DROOT     8)

;; 0x0000 is left unused, so that a stray null pointer is visible in tests.
(@const RES       0x40)      ;; results for the host, see $report:   40 bytes
(@const COUNT     0x70)      ;; scratch of $build:                   16 x u16
(@const OFFS      0xA0)      ;; the same:                            16 x u16
(@const ORDER     0xC0)      ;; order of the code-length lengths:    19 bytes
(@const CSYM      0xE0)      ;; entries of the code-length symbols:  19 x u32
(@const LSYM      0x140)     ;; entries of the literals and lengths: 288 x u32
(@const DSYM      0x5C0)     ;; entries of the distance symbols:     32 x u32
(@const DBASE     0x640)     ;; bases, plus PLACE, and masks of extra bits: 32 x 2 x u32
(@const LBASE     0x740)     ;; the same for lengths, without PLACE: 32 x 2 x u32
(@const DSORTED   0x840)     ;; what SORTED is, for distances:       32 x u16
(@const NEAR      0x880)     ;; NEAR[n] = first distance symbol whose distances are all >= n, n <= 16
(@const CRC       0x900)     ;; slice-by-8 CRC-32 tables:            8 x 256 x u32
(@const PERM      0x2900)    ;; PERM[d][i] = i mod d:                16 x 16 bytes
(@const CLENS     0x2A00)    ;; code-length lengths:                 19 bytes
(@const STEP      0x2A30)    ;; STEP[d] = largest multiple of d that is <= 16
(@const SORTED    0x2A40)    ;; scratch of $build: symbols by (length, symbol), 288 x u16
(@const CODES     0x2C80)    ;; decoding table of the code-length code: 128 x u32
;; Decoding tables of the current block. The first 2^root entries are found
;; with the next root bits; the tables for longer codes follow them. No code
;; needs more than these sizes, see docs/DESIGN.md.
(@const LTAB      0x2E80)    ;; literals and lengths:                4388 x u32
(@const PLACE     LTAB+1)    ;; where the first entry has its literals: see $fast
(@const DTAB      LTAB+4*LFIRST+4*292)   ;; distances:                       402 x u32
;; The same for the fixed code
(@const FLTAB     DTAB+4*402)    ;;                                  512 x u32
(@const FDTAB     FLTAB+4*512)   ;;                                  256 x u32
;; Scratch, for two functions that never run at the same time
(@const SECOND    FDTAB+4*256)   ;; of $join: literals to go second, 1024 x u32
(@const REST      SECOND+4*1024) ;; of $join: distances,             256 x u32
(@const FOLD      0x8600)    ;; of $crc32: FHIST bytes, and room for FCHUNK more
(@const FHIST     304)
(@const FCHUNK    2048)
(@const FTAIL     320)       ;; the most that is left at the end
(@const FMIN      600)       ;; shorter data goes through the tables
(@const LENS      0x9A00)    ;; code lengths of the current block:   316 bytes, and 15 more
(@const IN        0xA000)    ;; input region: the host writes compressed bytes here
(@const IN_SIZE   0x10000)
(@const IN_END    IN+IN_SIZE)
(@const WB        IN_END)    ;; window and output, to the end of memory
(@const WHIST     32768)
(@const OUTCAP    57344)
(@const WLIMIT    WB+WHIST+OUTCAP)

;; Table entries, u32, by bytes:
;;   0  bits 0..5   bits to take from the stream: codes and extra bits
;;      bit 6       LITERAL
;;   1  a literal, or else in bits 8..13 where the extra bits begin, plus 2
;;   2  a second literal that follows it, or else the length or distance symbol
;;      times 8: LBASE and DBASE, which that is an index into, have the rest
;;   3  how many bytes this makes, or what else it is
;; What there is:
;;   literals     one or two of them. Two come from $join.
;;   a match      3 to 226 bytes, or 227 for the longest, 258. Also from $join. The extra bits are those of the distance.
;;   LENGTH       a length alone. The code of a distance follows.
;;   a distance   0 in byte 3
;;   ELSEWHERE    the code is longer than the root. Bits 8..20 say where its table
;;                starts, in entries, and bits 21..23 with how many more bits it is
;;                indexed. This entry takes no bits itself.
;;   END          the end of the block
;;   INVALID      bits that are no code, or a symbol that must not occur
;; What "plus 2" is for: see $fast.
;;
;; For the code-length code they are runs, see $lengths:
;;   bits 0..5    bits to take            bits 14..17  the length to repeat
;;   bits 8..13   where the extra bits begin, plus 2
;;   bit 18       REPEAT: repeat the last one instead
;;   bits 19..22  how often               bits 23..29  mask of extra bits, that add to it
(@const LITERAL   0x40)
(@const ONE       0x1000000) ;; one byte of output
(@const LENGTH    0xFC000000)
(@const ELSEWHERE 0xFD000000)
(@const END       0xFE000000)
(@const INVALID   0xFF000000)
(@const REPEAT    0x40000)   ;; in CODES
(@const ONEBIT    0x101)     ;; one bit more in the code; but for literals

;; The decoder keeps output linear: bytes go to $wp in WB..$wend, and when less
;; than SLIDE bytes of room are left the last 32 KiB move down, to WHIST+OUTCAP
;; below $wend. That is WB, unless $grow has made more room: then what lies
;; before that place stays there.
(@const SLIDE     1024)
;; The fast loop runs while 8 input bytes and FASTOUT bytes of room are left.
;; One round writes at most three matches of 64 bytes, and one of 258 bytes in
;; five pieces of 64: 512.
(@const FASTOUT   516)
;; What a block counts for in a step's budget, on top of its bytes. The tables
;; of a dynamic block take as long to build as a few kilobytes take to
;; decode, and its header can be a dozen bytes. Without this the time of a step
;; would not follow its budget. $join counts for two more.
(@const BLOCKCOST 1024)
;; When $fast has made TRIAL bytes of a block, $join goes over its table. That
;; takes as long as decoding a kilobyte, so it is only done if the block may have
;; that much: sooner if there are ENOUGH input and room for output, or
;; else after LONGTRIAL.
(@const TRIAL     128)
(@const LONGTRIAL 2048)
(@const ENOUGH    512)
;; With that much input left, the wider table pays off.
(@const PLENTY    2048)
;; One symbol in 64 a length of 35 to 66 bytes: then copying 64 bytes for every match does.
(@const OFTEN     4096)
(@const MANY      64)

;; formats
(@const ZLIB      0)
(@const GZIP      1)
(@const RAW       2)

;; results of $step. Negative ones stick until the next $start.
(@const DONE      0)
(@const NEED      1)         ;; input region empty, stream not finished
(@const MORE      2)         ;; budget or output room used up
(@const E_HEADER  -1)
(@const E_DICT    -2)
(@const E_BTYPE   -3)
(@const E_STORED  -4)
(@const E_COUNTS  -5)
(@const E_CODES   -6)
(@const E_REPEAT  -7)
(@const E_NOEND   -8)
(@const E_LENS    -9)
(@const E_DISTS   -10)
(@const E_LCODE   -11)
(@const E_DCODE   -12)
(@const E_FAR     -13)
(@const E_CHECK   -14)
(@const E_LIMIT   -15)
(@const E_SIZE    -16)
(@const E_USAGE   -60)

;; decoder states. The first three are where a stream of that format starts.
(@const ST_ZHEAD  0)
(@const ST_GHEAD  1)
(@const ST_BLOCK  2)
(@const ST_GTIME  3)
(@const ST_GNEXT  4)
(@const ST_GXLEN  5)
(@const ST_GEXTRA 6)
(@const ST_GTEXT  7)
(@const ST_GHCRC  8)
(@const ST_SLEN   9)
(@const ST_STORED 10)
(@const ST_COUNTS 11)
(@const ST_CLENS  12)
(@const ST_LENS   13)
(@const ST_SYMBOL 14)
(@const ST_DIST   15)
(@const ST_MATCH  16)
(@const ST_ENDBLK 17)
(@const ST_CHECK  18)
(@const ST_GSIZE  19)
(@const ST_DONE   20)

(module $inflate
  (memory (export "memory") PAGES MOST)
  (global (export "result") i32 (i32.const RES))

  (data (i32.const ORDER) "\10\11\12\00\08\07\09\06\0a\05\0b\04\0c\03\0d\02\0e\01\0f")
  (data (i32.const NEAR) "\00\00\01\02\03\04\05\05\06\06\07\07\07\07\08\08\08")

  ;; input cursor: unread bytes are [$ip, $iend), and IN <= $ip <= $iend <= IN_END
  (global $ip    (mut i32) (i32.const IN))
  (global $iend  (mut i32) (i32.const IN))
  ;; stream
  (global $err   (mut i32) (i32.const E_USAGE))   ;; sticky error; set until the first $start
  (global $fmt   (mut i32) (i32.const 0))
  (global $limit (mut i64) (i64.const 0))         ;; most output bytes allowed
  (global $tin   (mut i64) (i64.const 0))         ;; input bytes consumed
  (global $tout  (mut i64) (i64.const 0))         ;; output bytes produced
  (global $check (mut i32) (i32.const 0))         ;; Adler-32 or CRC-32 of the output
  (global $crcin (mut i32) (i32.const 0))         ;; 1: keep $icrc
  (global $icrc  (mut i32) (i32.const 0))         ;; CRC-32 of the consumed input
  ;; decoder, saved between steps
  (global $st    (mut i32) (i32.const 0))
  (global $need  (mut i32) (i32.const 0))         ;; bits $st needs before it can run
  (global $bb    (mut i64) (i64.const 0))         ;; bit buffer, next bit lowest
  (global $bc    (mut i32) (i32.const 0))         ;; bits in it; those above are zero
  (global $wp    (mut i32) (i32.const WB))        ;; write position
  (global $wend  (mut i32) (i32.const WLIMIT))    ;; end of the room for output, and of memory
  (global $ck    (mut i32) (i32.const WB))        ;; output before it is in $check and $tout
  (global $lmask (mut i32) (i32.const 0))         ;; index mask of LTAB
  (global $trial (mut i32) (i32.const 0))         ;; bytes until $join goes over the tables of this block; 0 if it has
  (global $long  (mut i32) (i32.const 0))         ;; $join found many lengths of 35 to 66 bytes
  (global $fixed (mut i32) (i32.const 0))         ;; the fixed code is in LTAB and DTAB
  (global $last  (mut i32) (i32.const 0))         ;; the current block is the last one
  (global $left  (mut i32) (i32.const 0))         ;; bytes left of a stored block, match or gzip field
  (global $dist  (mut i32) (i32.const 0))
  (global $nlen  (mut i32) (i32.const 0))         ;; dynamic block: literal/length codes,
  (global $ncoded (mut i32) (i32.const 0))        ;;   those of them that have a length, for $join
  (global $nall  (mut i32) (i32.const 0))         ;;   those plus distance codes,
  (global $ncode (mut i32) (i32.const 0))         ;;   code-length codes,
  (global $have  (mut i32) (i32.const 0))         ;;   lengths read so far
  (global $gflag (mut i32) (i32.const 0))         ;; gzip: header parts still to come
  (global $ghcrc (mut i32) (i32.const 0))         ;; gzip: CRC-32 of the header, inverted

  ;; ==== 2. input region ===================================================

  ;; Make so many pages more room for output. Returns 0 if they are not to be had,
  ;; and else 1: then all views of the memory from before are gone.
  (func (export "grow") (param $pages i32) (result i32)
    (if (i32.eq (memory.grow (local.get $pages)) (i32.const -1)) (then (return (i32.const 0))))
    (global.set $wend (i32.shl (memory.size) (i32.const 16)))
    (i32.const 1))

  ;; Move unread input to the start of the region; returns the free space
  ;; behind it. The host then writes at RES[1] and calls commit.
  (func (export "begin") (result i32)
    (local $n i32)
    (local.set $n (i32.sub (global.get $iend) (global.get $ip)))
    (memory.copy (i32.const IN) (global.get $ip) (local.get $n))
    (global.set $ip (i32.const IN))
    (global.set $iend (i32.add (i32.const IN) (local.get $n)))
    (call $cursor)
    (i32.sub (i32.const IN_SIZE) (local.get $n)))

  ;; n more bytes are ready. E_USAGE, and no change, if they cannot have fitted.
  (func (export "commit") (param $n i32) (result i32)
    (if (i32.gt_u (local.get $n) (i32.sub (i32.const IN_END) (global.get $iend)))
      (then (return (i32.const E_USAGE))))
    (global.set $iend (i32.add (global.get $iend) (local.get $n)))
    (call $cursor)
    (i32.const 0))

  ;; Drop n unread bytes. E_USAGE, and no change, if there are fewer.
  (func (export "skip") (param $n i32) (result i32)
    (if (i32.gt_u (local.get $n) (i32.sub (global.get $iend) (global.get $ip)))
      (then (return (i32.const E_USAGE))))
    (global.set $ip (i32.add (global.get $ip) (local.get $n)))
    (call $cursor)
    (i32.const 0))

  ;; RES[0..1]: the input cursor
  (func $cursor
    (i32.store (i32.const RES) (global.get $ip))
    (i32.store (i32.const RES+4) (global.get $iend)))

  ;; ==== 3. checksums ======================================================

  ;; CRC-32 (reflected, polynomial 0xEDB88320) of [$p, $p+$len).
  ;;
  ;; A CRC is a remainder: the message is a polynomial over GF(2), and only its
  ;; value mod P counts. x^2400 + x^1240 + x^936 + x^712 + 1 is a multiple of P,
  ;; and all its exponents are whole bytes. So a byte can be removed if it is
  ;; added (xor) to the bytes 145, 183, 211 and 300 places further on. That goes
  ;; for 16 bytes at a time, without a table, until few are left; those go
  ;; through the tables. The idea is Chorba, by Sam Russell (2024); this multiple
  ;; was searched for so that byte shifts and few terms are enough.
  ;;
  ;; FOLD holds what the last FHIST bytes had become when it was their turn, and
  ;; behind it the same for up to FCHUNK bytes more.
  (func $crc32 (export "crc32") (param $crc i32) (param $p i32) (param $len i32) (result i32)
    (local $i i32) (local $end i32)
    ;; all of it if it is short, or else what makes $len a multiple of 16
    (local.set $i (select (local.get $len) (i32.and (local.get $len) (i32.const 15)) (i32.lt_u (local.get $len) (i32.const FMIN))))
    (local.set $crc (call $crctab (i32.xor (local.get $crc) (i32.const -1)) (local.get $p) (local.get $i)))
    (local.set $p (i32.add (local.get $p) (local.get $i)))
    (if (i32.eqz (local.tee $len (i32.sub (local.get $len) (local.get $i)))) (then (return (i32.xor (local.get $crc) (i32.const -1)))))
    ;; the running CRC is added to the first four bytes: the ones 300 before them do that
    (memory.fill (i32.const FOLD) (i32.const 0) (i32.const FHIST))
    (i32.store (i32.const FOLD+4) (local.get $crc))
    (loop $chunk
      (local.set $end (i32.and (call $min (i32.sub (local.get $len) (i32.const FHIST)) (i32.const FCHUNK)) (i32.const -32)))
      (local.set $i (i32.const 0))
      (loop $next
        (v128.store offset=FOLD+FHIST align=1 (local.get $i)
          (v128.xor (v128.load align=1 (i32.add (local.get $p) (local.get $i)))
          (v128.xor (v128.xor (v128.load offset=FOLD+159 align=1 (local.get $i)) (v128.load offset=FOLD+121 align=1 (local.get $i)))
                    (v128.xor (v128.load offset=FOLD+93 align=1 (local.get $i)) (v128.load offset=FOLD+4 align=1 (local.get $i))))))
        (v128.store offset=FOLD+FHIST+16 align=1 (local.get $i)
          (v128.xor (v128.load offset=16 align=1 (i32.add (local.get $p) (local.get $i)))
          (v128.xor (v128.xor (v128.load offset=FOLD+175 align=1 (local.get $i)) (v128.load offset=FOLD+137 align=1 (local.get $i)))
                    (v128.xor (v128.load offset=FOLD+109 align=1 (local.get $i)) (v128.load offset=FOLD+20 align=1 (local.get $i))))))
        (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 32))) (local.get $end))))
      (local.set $p (i32.add (local.get $p) (local.get $end)))
      (local.set $len (i32.sub (local.get $len) (local.get $end)))
      ;; the last FHIST bytes are the history of the next chunk
      (local.set $i (i32.const 0))
      (loop $next
        (v128.store offset=FOLD (local.get $i) (v128.load offset=FOLD (i32.add (local.get $i) (local.get $end))))
        (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (i32.const FHIST))))
      (br_if $chunk (i32.ge_u (local.get $len) (i32.const FHIST+32))))
    ;; FHIST or 16 more bytes are left, and nothing is removed any more
    (memory.fill (i32.const FOLD+FHIST) (i32.const 0) (i32.const FTAIL))
    (local.set $i (i32.const 0))
    (loop $next
      (v128.store offset=FOLD+FHIST+FTAIL align=1 (local.get $i)
        (v128.xor (v128.load align=1 (i32.add (local.get $p) (local.get $i)))
        (v128.xor (v128.xor (v128.load offset=FOLD+159 align=1 (local.get $i)) (v128.load offset=FOLD+121 align=1 (local.get $i)))
                  (v128.xor (v128.load offset=FOLD+93 align=1 (local.get $i)) (v128.load offset=FOLD+4 align=1 (local.get $i))))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $len))))
    (i32.xor (call $crctab (i32.const 0) (i32.const FOLD+FHIST+FTAIL) (local.get $len)) (i32.const -1)))

  ;; The same for short data and without inverting $crc, eight bytes at a time:
  ;; CRC[k][b] is the CRC of byte b followed by k zero bytes.
  (func $crctab (param $crc i32) (param $p i32) (param $len i32) (result i32)
    (local $a i32) (local $b i32)
    (block $end (loop $next
      (br_if $end (i32.lt_u (local.get $len) (i32.const 8)))
      (local.set $a (i32.xor (i32.load align=1 (local.get $p)) (local.get $crc)))
      (local.set $b (i32.load offset=4 align=1 (local.get $p)))
      (local.set $crc
        (i32.xor
          (i32.xor
            (i32.xor (i32.load offset=CRC+7168 (i32.and (i32.shl   (local.get $a) (i32.const 2)) (i32.const 1020)))
                     (i32.load offset=CRC+6144 (i32.and (i32.shr_u (local.get $a) (i32.const 6)) (i32.const 1020))))
            (i32.xor (i32.load offset=CRC+5120 (i32.and (i32.shr_u (local.get $a) (i32.const 14)) (i32.const 1020)))
                     (i32.load offset=CRC+4096 (i32.and (i32.shr_u (local.get $a) (i32.const 22)) (i32.const 1020)))))
          (i32.xor
            (i32.xor (i32.load offset=CRC+3072 (i32.and (i32.shl   (local.get $b) (i32.const 2)) (i32.const 1020)))
                     (i32.load offset=CRC+2048 (i32.and (i32.shr_u (local.get $b) (i32.const 6)) (i32.const 1020))))
            (i32.xor (i32.load offset=CRC+1024 (i32.and (i32.shr_u (local.get $b) (i32.const 14)) (i32.const 1020)))
                     (i32.load offset=CRC      (i32.and (i32.shr_u (local.get $b) (i32.const 22)) (i32.const 1020)))))))
      (local.set $p (i32.add (local.get $p) (i32.const 8)))
      (local.set $len (i32.sub (local.get $len) (i32.const 8)))
      (br $next)))
    (block $end (loop $next
      (br_if $end (i32.eqz (local.get $len)))
      (local.set $crc (call $crcbyte (local.get $crc) (i32.load8_u (local.get $p))))
      (local.set $p (i32.add (local.get $p) (i32.const 1)))
      (local.set $len (i32.sub (local.get $len) (i32.const 1)))
      (br $next)))
    (local.get $crc))

  ;; one byte (the low one of $byte) into an inverted CRC
  (func $crcbyte (param $crc i32) (param $byte i32) (result i32)
    (i32.xor (i32.shr_u (local.get $crc) (i32.const 8))
      (i32.load offset=CRC (i32.shl (i32.and (i32.xor (local.get $crc) (local.get $byte)) (i32.const 255)) (i32.const 2)))))

  ;; Adler-32 of [$p, $p+$len): s1 = seed + sum of bytes, s2 = sum of all
  ;; the s1, both mod 65521. The modulo is taken once per block of at most
  ;; 5504 bytes. It could be 5552, the most for which 255*n*(n+1)/2 + (n+1)*65520 < 2^32,
  ;; but that is not a multiple of 64.
  ;; For the first k = 64*m bytes of a block, with groups j of 64 bytes b:
  ;;   s1' = s1 + sum b
  ;;   s2' = s2 + k*s1 + 64 * sum_j(bytes summed before group j) + sum_j sum_i (64-i)*b[j][i]
  ;; The last sum is taken by pairs of bytes: (63-i)*(b[i]+b[i+1]) + b[i] for
  ;; even i. $c0 to $c3 add up the pairs of each column in 16 bits, and the weights
  ;; are applied once per run of 32 groups. A pair is at most 510: 32 of those are
  ;; below 2^15, and 4 * 32 of them, the most in a lane of $g, below 2^16.
  ;; $vs is the running byte sum, $vp the sum of $vs before each group and $vw
  ;; the weighted sum. Every partial sum is at most the exact s2', so u32 lanes
  ;; cannot wrap.
  (func $adler32 (export "adler32") (param $adler i32) (param $p i32) (param $len i32) (result i32)
    (local $s1 i32) (local $s2 i32) (local $n i32) (local $k i32) (local $end i32) (local $stop i32)
    (local $v v128) (local $t v128) (local $vs v128) (local $vp v128) (local $vw v128) (local $w v128) (local $g v128)
    (local $c0 v128) (local $c1 v128) (local $c2 v128) (local $c3 v128)
    (local.set $s1 (i32.and (local.get $adler) (i32.const 0xffff)))
    (local.set $s2 (i32.shr_u (local.get $adler) (i32.const 16)))
    (block $done (loop $block
      (br_if $done (i32.eqz (local.get $len)))
      (local.set $n (call $min (local.get $len) (i32.const 5504)))
      (local.set $len (i32.sub (local.get $len) (local.get $n)))
      (if (local.tee $k (i32.and (local.get $n) (i32.const -64)))
        (then
          (local.set $n (i32.sub (local.get $n) (local.get $k)))
          (local.set $s2 (i32.add (local.get $s2) (i32.mul (local.get $s1) (local.get $k))))
          (local.set $vs (v128.const i64x2 0 0)) (local.set $vp (local.get $vs)) (local.set $vw (local.get $vs))
          (local.set $end (i32.add (local.get $p) (local.get $k)))
          (loop $run
            (local.set $stop (call $min (local.get $end) (i32.add (local.get $p) (i32.const 2048))))
            (local.set $w (v128.const i64x2 0 0))
            (local.set $c0 (local.get $w)) (local.set $c1 (local.get $w)) (local.set $c2 (local.get $w)) (local.set $c3 (local.get $w))
            (loop $group
              (local.set $vp (i32x4.add (local.get $vp) (local.get $vs)))
              (local.set $v (v128.load align=1 (local.get $p)))
              (local.set $w (i16x8.add (local.get $w) (local.get $v)))
              (local.set $t (i16x8.extadd_pairwise_i8x16_u (local.get $v)))
              (local.set $c0 (i16x8.add (local.get $c0) (local.get $t)))
              (local.set $g (local.get $t))
              (local.set $v (v128.load offset=16 align=1 (local.get $p)))
              (local.set $w (i16x8.add (local.get $w) (local.get $v)))
              (local.set $t (i16x8.extadd_pairwise_i8x16_u (local.get $v)))
              (local.set $c1 (i16x8.add (local.get $c1) (local.get $t)))
              (local.set $g (i16x8.add (local.get $g) (local.get $t)))
              (local.set $v (v128.load offset=32 align=1 (local.get $p)))
              (local.set $w (i16x8.add (local.get $w) (local.get $v)))
              (local.set $t (i16x8.extadd_pairwise_i8x16_u (local.get $v)))
              (local.set $c2 (i16x8.add (local.get $c2) (local.get $t)))
              (local.set $g (i16x8.add (local.get $g) (local.get $t)))
              (local.set $v (v128.load offset=48 align=1 (local.get $p)))
              (local.set $w (i16x8.add (local.get $w) (local.get $v)))
              (local.set $t (i16x8.extadd_pairwise_i8x16_u (local.get $v)))
              (local.set $c3 (i16x8.add (local.get $c3) (local.get $t)))
              (local.set $g (i16x8.add (local.get $g) (local.get $t)))
              (local.set $vs (i32x4.add (local.get $vs) (i32x4.extadd_pairwise_i16x8_u (local.get $g))))
              (br_if $group (i32.lt_u (local.tee $p (i32.add (local.get $p) (i32.const 64))) (local.get $stop))))
            ;; The even bytes come for free. A lane of $g is now even + odd, and one of $w is even + 256 * odd,
            ;; modulo 65536, so 257 * $w - 256 * $g is even + 65536 * odd.
            (local.set $g (i16x8.add (i16x8.add (local.get $c0) (local.get $c1)) (i16x8.add (local.get $c2) (local.get $c3))))
            (local.set $w (i16x8.add (i16x8.mul (local.get $w) (v128.const i16x8 257 257 257 257 257 257 257 257))
              (i16x8.mul (local.get $g) (v128.const i16x8 65280 65280 65280 65280 65280 65280 65280 65280))))
            (local.set $vw (i32x4.add (local.get $vw) (i32x4.extadd_pairwise_i16x8_u (local.get $w))))
            (local.set $vw (i32x4.add (local.get $vw) (i32x4.dot_i16x8_s (local.get $c0) (v128.const i16x8 63 61 59 57 55 53 51 49))))
            (local.set $vw (i32x4.add (local.get $vw) (i32x4.dot_i16x8_s (local.get $c1) (v128.const i16x8 47 45 43 41 39 37 35 33))))
            (local.set $vw (i32x4.add (local.get $vw) (i32x4.dot_i16x8_s (local.get $c2) (v128.const i16x8 31 29 27 25 23 21 19 17))))
            (local.set $vw (i32x4.add (local.get $vw) (i32x4.dot_i16x8_s (local.get $c3) (v128.const i16x8 15 13 11 9 7 5 3 1))))
            (br_if $run (i32.lt_u (local.get $p) (local.get $end))))
          (local.set $s1 (i32.add (local.get $s1) (call $hsum (local.get $vs))))
          (local.set $s2 (i32.add (local.get $s2)
            (i32.add (i32.mul (call $hsum (local.get $vp)) (i32.const 64)) (call $hsum (local.get $vw)))))))
      (block $end (loop $next
        (br_if $end (i32.eqz (local.get $n)))
        (local.set $s1 (i32.add (local.get $s1) (i32.load8_u (local.get $p))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (local.set $n (i32.sub (local.get $n) (i32.const 1)))
        (br $next)))
      (local.set $s1 (i32.rem_u (local.get $s1) (i32.const 65521)))
      (local.set $s2 (i32.rem_u (local.get $s2) (i32.const 65521)))
      (br $block)))
    (i32.or (i32.shl (local.get $s2) (i32.const 16)) (local.get $s1)))

  ;; sum of the four lanes
  (func $hsum (param $v v128) (result i32)
    (i32.add (i32.add (i32x4.extract_lane 0 (local.get $v)) (i32x4.extract_lane 1 (local.get $v)))
             (i32.add (i32x4.extract_lane 2 (local.get $v)) (i32x4.extract_lane 3 (local.get $v)))))

  (func $min (param $a i32) (param $b i32) (result i32)
    (select (local.get $a) (local.get $b) (i32.lt_u (local.get $a) (local.get $b))))
  ;; the low $n bits of $w, $n < 64
  (func $low (param $w i64) (param $n i32) (result i64)
    (i64.and (local.get $w) (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $n))) (i64.const 1))))

  ;; ==== 4. Huffman tables =================================================

  ;; Build the table at $t from $n code lengths (each 0..15) at $lens. $symtab
  ;; has the entry of each symbol, without the length of its code. $root says
  ;; how many bits index the first level.
  ;; Returns the index mask of the first level, or -1 if the lengths do not
  ;; form a usable code, by zlib's rules: the code must be complete, except
  ;; that a set with no codes is allowed, and so is a single code of length 1
  ;; (but not in the code-length code, root 7).
  ;;
  ;; The first level has 2^r entries. For literals r = min(root, longest code),
  ;; so that a small block pays for a small table; the others are always full.
  ;; It grows by doubling: once the codes of length <= len are in, the first
  ;; 2^len entries are final, and copying them onto the next 2^len repeats every
  ;; shorter code with its period. So each code costs one store, at its
  ;; bit-reversed value $huff. In an allowed incomplete code, slots that no code
  ;; reaches keep the first entry, INVALID.
  ;;
  ;; Codes longer than the root share a second-level table with all those that
  ;; begin with the same root bits. It is as large as the longest of them needs.
  ;;
  ;; Bounds: SORTED gets one entry per symbol, $n <= 288. $huff has $len bits,
  ;; because the set is not over-subscribed. The second levels fit because the
  ;; code is complete; docs/DESIGN.md says how large they can get.
  (func $build (param $lens i32) (param $n i32) (param $t i32) (param $root i32) (param $symtab i32) (result i32)
    (local $i i32) (local $len i32) (local $left i32) (local $p i32) (local $c i32) (local $huff i32)
    (local $syms i32) (local $size i32) (local $used i32) (local $x i32) (local $max i32) (local $w i64)
    (local $sorted i32) (local $first i32) (local $sub i32) (local $bits i32) (local $prefix i32) (local $next i32)
    (local.set $sorted (select (i32.const DSORTED) (i32.const SORTED) (i32.eq (local.get $root) (i32.const DROOT))))   ;; $join needs the other one later
    ;; Count the codes of each length. Eight zeros in a row, which dynamic
    ;; blocks are full of, are skipped at once. That load may reach 7 bytes
    ;; past the last length; what it finds there only decides between
    ;; stepping by 8 and by 1.
    (memory.fill (i32.const COUNT) (i32.const 0) (i32.const 32))
    (loop $next
      (if (i64.eqz (local.tee $w (i64.load align=1 (i32.add (local.get $lens) (local.get $i)))))
        (then (local.set $i (i32.add (local.get $i) (i32.const 8))))
        (else
          (local.set $p (i32.shl (i32.and (i32.wrap_i64 (local.get $w)) (i32.const 15)) (i32.const 1)))
          (i32.store16 offset=COUNT (local.get $p) (i32.add (i32.load16_u offset=COUNT (local.get $p)) (i32.const 1)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))))
      (br_if $next (i32.lt_u (local.get $i) (local.get $n))))
    ;; $left: codes of length $len still free; below 0 the set is over-subscribed.
    ;; OFFS[len]: where the symbols of that length start in SORTED.
    (local.set $left (i32.const 1))
    (local.set $len (i32.const 1))
    (loop $next
      (local.set $x (i32.shl (local.get $len) (i32.const 1)))
      (i32.store16 offset=OFFS (local.get $x) (local.get $used))
      (local.set $c (i32.load16_u offset=COUNT (local.get $x)))
      (local.set $used (i32.add (local.get $used) (local.get $c)))
      (if (local.get $c) (then (local.set $max (local.get $len))))
      (local.set $left (i32.sub (i32.shl (local.get $left) (i32.const 1)) (local.get $c)))
      (if (i32.lt_s (local.get $left) (i32.const 0)) (then (return (i32.const -1))))
      (br_if $next (i32.lt_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (i32.const 16))))
    (if (local.get $left) ;; incomplete: allowed only with no code, or one of length 1
      (then (if (i32.or (i32.ne (i32.load16_u (i32.const COUNT+2)) (local.get $used))
                        (i32.and (local.get $used) (i32.eq (local.get $root) (i32.const 7))))
        (then (return (i32.const -1))))))
    ;; Sort the symbols by (length, symbol), again without the zeros. The few that
    ;; are not skipped go behind the others: that costs a store, but a branch would
    ;; often be mispredicted.
    (i32.store16 (i32.const OFFS) (local.get $used))
    (if (i32.eq (local.get $root) (i32.const LROOT)) (then (global.set $ncoded (local.get $used))))
    (local.set $i (i32.const 0))
    (loop $next
      (if (i64.eqz (local.tee $w (i64.load align=1 (i32.add (local.get $lens) (local.get $i)))))
        (then (local.set $i (i32.add (local.get $i) (i32.const 8))))
        (else
          (local.set $p (i32.shl (i32.and (i32.wrap_i64 (local.get $w)) (i32.const 15)) (i32.const 1)))
          (local.set $x (i32.load16_u offset=OFFS (local.get $p)))
          (i32.store16 (i32.add (local.get $sorted) (i32.shl (local.get $x) (i32.const 1))) (local.get $i))
          (i32.store16 offset=OFFS (local.get $p) (i32.add (local.get $x) (i32.const 1)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))))
      (br_if $next (i32.lt_u (local.get $i) (local.get $n))))
    ;; the first level
    (local.set $first (local.get $root))
    (if (i32.eq (local.get $root) (i32.const LROOT))
      (then (local.set $first (call $min (local.get $max) (local.get $root)))))
    ;; what stands for a missing code; as a code length that is one zero, as in zlib
    (i32.store (local.get $t) (select (i32.const 0x80301) (i32.const INVALID+0x301) (i32.eq (local.get $root) (i32.const 7))))
    (local.set $syms (local.get $sorted))
    (local.set $size (i32.const 4))
    (local.set $len (i32.const 1))
    (loop $length
      ;; double it, 16 bytes at a time; below that the store runs past the new
      ;; half into slots that are written later or never read
      (local.set $p (local.get $t))
      (local.set $x (i32.add (local.get $t) (local.get $size)))
      (loop $next
        (v128.store align=4 (i32.add (local.get $p) (local.get $size)) (v128.load align=4 (local.get $p)))
        (br_if $next (i32.lt_u (local.tee $p (i32.add (local.get $p) (i32.const 16))) (local.get $x))))
      (local.set $size (i32.shl (local.get $size) (i32.const 1)))
      (local.set $c (i32.load16_u offset=COUNT (i32.shl (local.get $len) (i32.const 1))))
      (local.set $p (i32.mul (local.get $len) (i32.const ONEBIT)))
      (local.set $i (i32.sub (i32.shl (i32.const 1) (local.get $len)) (i32.const 1)))
      (block $end (loop $code
        (br_if $end (i32.eqz (local.get $c)))
        ;; $put and $after, but a call would take as long as they do
        (local.set $x (i32.load (i32.add (local.get $symtab) (i32.shl (i32.load16_u (local.get $syms)) (i32.const 2)))))
        (i32.store (i32.add (local.get $t) (i32.shl (local.get $huff) (i32.const 2))) (i32.add (local.get $x)
          (select (local.get $len) (local.get $p) (i32.and (local.get $x) (i32.const LITERAL)))))
        (local.set $syms (i32.add (local.get $syms) (i32.const 2)))
        (local.set $x (i32.shr_u (i32.const 0x80000000) (i32.clz (i32.xor (local.get $huff) (local.get $i)))))
        (local.set $huff (i32.or (i32.and (local.get $huff) (i32.sub (local.get $x) (i32.const 1))) (local.get $x)))
        (local.set $c (i32.sub (local.get $c) (i32.const 1)))
        (br $code)))
      (br_if $length (i32.le_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (local.get $first))))
    ;; the second level
    (local.set $prefix (i32.const -1))
    (local.set $next (select (i32.const LFIRST) (i32.shl (i32.const 1) (local.get $root)) (i32.eq (local.get $root) (i32.const LROOT))))
    (loop $length
     (if (i32.le_u (local.get $len) (local.get $max))
      (then
       (local.set $c (i32.load16_u offset=COUNT (i32.shl (local.get $len) (i32.const 1))))
       (block $end (loop $code
        (br_if $end (i32.eqz (local.get $c)))
        (if (i32.ne (local.get $prefix) (local.tee $x (i32.and (local.get $huff) (i32.sub (i32.shl (i32.const 1) (local.get $root)) (i32.const 1)))))
          (then
            ;; These are the next root bits. Their codes fill a table of $bits
            ;; bits once as many are left as it has room for.
            (local.set $prefix (local.get $x))
            (local.set $sub (local.get $next))
            (local.set $bits (i32.sub (local.get $len) (local.get $root)))
            (local.set $left (i32.sub (i32.shl (i32.const 1) (local.get $bits)) (local.get $c)))
            (local.set $i (local.get $len))
            (block $fits (loop $grow
              (br_if $fits (i32.le_s (local.get $left) (i32.const 0)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (local.set $bits (i32.add (local.get $bits) (i32.const 1)))
              (local.set $left (i32.sub (i32.shl (local.get $left) (i32.const 1)) (i32.load16_u offset=COUNT (i32.shl (local.get $i) (i32.const 1)))))
              (br $grow)))
            (local.set $next (i32.add (local.get $next) (i32.shl (i32.const 1) (local.get $bits))))
            (i32.store (i32.add (local.get $t) (i32.shl (local.get $prefix) (i32.const 2)))
              (i32.or (i32.const ELSEWHERE)
                      (i32.or (i32.shl (local.get $sub) (i32.const 8)) (i32.shl (local.get $bits) (i32.const 21)))))))
        (local.set $x (i32.shr_u (local.get $huff) (local.get $root)))
        (loop $fill
          (call $put (i32.add (local.get $t) (i32.shl (i32.add (local.get $sub) (local.get $x)) (i32.const 2)))
                     (local.get $symtab) (i32.load16_u (local.get $syms)) (local.get $len))
          (br_if $fill (i32.lt_u (local.tee $x (i32.add (local.get $x) (i32.shl (i32.const 1) (i32.sub (local.get $len) (local.get $root)))))
                                 (i32.shl (i32.const 1) (local.get $bits)))))
        (local.set $syms (i32.add (local.get $syms) (i32.const 2)))
        (local.set $huff (call $after (local.get $huff) (local.get $len)))
        (local.set $c (i32.sub (local.get $c) (i32.const 1)))
        (br $code)))
       (local.set $len (i32.add (local.get $len) (i32.const 1)))
       (br $length))))
    (i32.sub (i32.shl (i32.const 1) (local.get $first)) (i32.const 1)))

  ;; the entry of $sym, whose code has $len bits, to $to
  (func $put (param $to i32) (param $symtab i32) (param $sym i32) (param $len i32)
    (local $e i32)
    (local.set $e (i32.load (i32.add (local.get $symtab) (i32.shl (local.get $sym) (i32.const 2)))))
    (i32.store (local.get $to) (i32.add (local.get $e)
      (i32.mul (local.get $len) (select (i32.const 1) (i32.const ONEBIT) (i32.and (local.get $e) (i32.const LITERAL)))))))

  ;; The code after $huff, both $len bits with the first bit lowest: the last
  ;; bit that is 0 becomes 1, and those behind it 0.
  (func $after (param $huff i32) (param $len i32) (result i32)
    (local $bit i32)
    (local.set $bit (i32.shr_u (i32.const 0x80000000) (i32.clz (i32.xor (local.get $huff)
      (i32.sub (i32.shl (i32.const 1) (local.get $len)) (i32.const 1))))))
    (i32.or (i32.and (local.get $huff) (i32.sub (local.get $bit) (i32.const 1))) (local.get $bit)))

  ;; Go over the tables of a block that has turned out to be worth it. What
  ;; follows a code in the index is the start of the next one. Where that
  ;; settles it, one entry takes both: two literals, or a length and the code of
  ;; its distance. Then most of what compressed data is made of takes one
  ;; lookup.
  ;;
  ;; The table is made 2^$root entries large first. All entries of a code of $n
  ;; bits are filled at once: its index, and above it any $root-$n bits. SECOND
  ;; and REST have, for these bits, what the other symbol adds to the entry.
  ;; They are indexed with 10 and 8 bits. What needs more, or a second lookup, has
  ;; got a number of bits there that never fits.
  (func $join (param $root i32)
    (local $i i32) (local $n i32) (local $k i32) (local $p i32) (local $huff i32) (local $sym i32) (local $e i32)
    (local $shortest i32) (local $more i32) (local $extra i32) (local $len i32) (local $end i32) (local $gap i32) (local $often i32)
    (local $v v128) (local $was v128) (local $most v128) (local $least v128)
    (loop $double
      (local.set $n (i32.shl (i32.add (global.get $lmask) (i32.const 1)) (i32.const 2)))
      (if (i32.lt_u (local.get $n) (i32.shl (i32.const 4) (local.get $root)))
        (then
          (memory.copy (i32.add (i32.const LTAB) (local.get $n)) (i32.const LTAB) (local.get $n))
          (global.set $lmask (i32.add (i32.shl (global.get $lmask) (i32.const 1)) (i32.const 1)))
          (br $double))))
    ;; the shortest code of a literal, or $root if none is shorter
    (local.set $shortest (local.get $root))
    (block $found (loop $next
      (local.set $sym (i32.load16_u offset=SORTED (i32.shl (local.get $i) (i32.const 1))))
      (if (i32.lt_u (local.get $sym) (i32.const 256))
        (then (local.set $shortest (call $min (i32.load8_u offset=LENS (local.get $sym)) (local.get $root))) (br $found)))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (global.get $ncoded)))))
    ;; SECOND: a literal's bits, one more byte, and which. Only what can follow the shortest code is needed.
    (local.set $end (call $min (i32.shl (i32.const 4) (i32.sub (local.get $root) (local.get $shortest))) (i32.const 4096)))
    (local.set $i (i32.const 0))
    (loop $next
      (local.set $v (v128.load offset=LTAB (local.get $i)))
      (v128.store offset=SECOND align=4 (local.get $i) (v128.bitselect
        (v128.or (v128.or (v128.and (local.get $v) (v128.const i32x4 63 63 63 63)) (v128.const i32x4 ONE ONE ONE ONE))
                 (i32x4.shl (v128.and (local.get $v) (v128.const i32x4 0xff00 0xff00 0xff00 0xff00)) (i32.const 8)))
        (v128.const i32x4 63 63 63 63)
        ;; LITERAL, and up to 10 bits
        (i32x4.le_u (v128.xor (v128.and (local.get $v) (v128.const i32x4 0x7f 0x7f 0x7f 0x7f)) (v128.const i32x4 LITERAL LITERAL LITERAL LITERAL)) (v128.const i32x4 10 10 10 10))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (local.get $end))))
    ;; REST: distances as they are
    (local.set $i (i32.const 0))
    (loop $next
      (local.set $v (v128.load offset=DTAB align=4 (local.get $i)))
      (v128.store offset=REST align=4 (local.get $i) (v128.bitselect (local.get $v) (v128.const i32x4 0x3f00 0x3f00 0x3f00 0x3f00)
        (i32x4.lt_u (local.get $v) (v128.const i32x4 ONE ONE ONE ONE))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 16))) (i32.const 1024))))
    ;; Now the codes, as in $build. At least two bits have to be left, because four entries are filled at once.
    (local.set $i (i32.const 0))
    (block $done (loop $code
      (local.set $sym (i32.load16_u offset=SORTED (i32.shl (local.get $i) (i32.const 1))))
      (local.set $n (i32.load8_u offset=LENS (local.get $sym)))
      (br_if $done (i32.gt_u (local.get $n) (i32.sub (local.get $root) (i32.const 2))))
      (local.set $e (i32.load offset=LTAB (local.tee $p (i32.shl (local.get $huff) (i32.const 2)))))
      (local.set $was (i32x4.splat (local.get $e)))
      (if (i32.lt_u (local.get $sym) (i32.const 256))
        (then
          (if (i32.le_u (i32.add (local.get $n) (local.get $shortest)) (local.get $root))
            (then
              (local.set $most (i32x4.splat (i32.sub (local.get $root) (local.get $n))))
              (local.set $end (i32.shl (i32.const 4) (i32.sub (local.get $root) (local.get $n))))
              (local.set $gap (i32.shl (i32.const 4) (local.get $n)))
              (local.set $k (i32.const 0))
              (loop $next
                (local.set $v (v128.load offset=SECOND align=4 (i32.and (local.get $k) (i32.const 4095))))
                (local.set $v (i32x4.add (local.get $was) (v128.and (local.get $v)
                  (i32x4.le_u (v128.and (local.get $v) (v128.const i32x4 63 63 63 63)) (local.get $most)))))
                ;; four entries, 2^$n apart
                (i32.store offset=LTAB (local.get $p) (i32x4.extract_lane 0 (local.get $v)))
                (i32.store offset=LTAB (local.tee $p (i32.add (local.get $p) (local.get $gap))) (i32x4.extract_lane 1 (local.get $v)))
                (i32.store offset=LTAB (local.tee $p (i32.add (local.get $p) (local.get $gap))) (i32x4.extract_lane 2 (local.get $v)))
                (i32.store offset=LTAB (local.tee $p (i32.add (local.get $p) (local.get $gap))) (i32x4.extract_lane 3 (local.get $v)))
                (local.set $p (i32.add (local.get $p) (local.get $gap)))
                (br_if $next (i32.lt_u (local.tee $k (i32.add (local.get $k) (i32.const 16))) (local.get $end)))))))
        (else
          ;; 256 is the end of the block, and 284 is for lengths that do not fit in byte 3. That of 285, 258,
          ;; does not either, but very compressible data is made of it: it goes there as 227.
          (local.set $extra (i32.sub (i32.and (local.get $e) (i32.const 63)) (local.get $n)))
          ;; how often the lengths from 35 to 66, symbols 273 to 276, are expected, in OFTENths
          (if (i32.lt_u (i32.sub (local.get $sym) (i32.const 273)) (i32.const 4))
            (then (local.set $often (i32.add (local.get $often) (i32.shr_u (i32.const OFTEN) (local.get $n))))))
          (if (i32.and (i32.or (i32.lt_u (i32.sub (local.get $sym) (i32.const 257)) (i32.const 27)) (i32.eq (local.get $sym) (i32.const 285)))
                       (i32.le_u (i32.add (local.get $n) (local.get $extra)) (i32.sub (local.get $root) (i32.const 2))))
            (then
              ;; each value of the extra bits makes a code of its own, of $n + $extra bits
              (local.set $len (call $min (i32.load offset=LBASE (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255))) (i32.const 227)))
              (local.set $n (i32.add (local.get $n) (local.get $extra)))
              (local.set $most (i32x4.splat (i32.shl (i32.sub (i32.add (local.get $root) (i32.const 2)) (local.get $n)) (i32.const 8))))
              (local.set $end (i32.shl (i32.const 4) (i32.sub (local.get $root) (local.get $n))))
              (local.set $gap (i32.shl (i32.const 4) (local.get $n)))
              (local.set $more (i32.const 0))
              (loop $each
                ;; $fast copies 16 bytes at a time. A match that reaches into itself, from closer than that, is left to its slower path.
                (local.set $least (i32x4.splat (i32.shl (i32.load8_u offset=NEAR (select (local.get $len) (i32.const 16) (i32.lt_u (local.get $len) (i32.const 16)))) (i32.const 19))))
                (local.set $e (i32.add (i32.shl (local.get $len) (i32.const 24)) (i32.mul (local.get $n) (i32.const ONEBIT))))
                (local.set $p (i32.shl (i32.or (local.get $huff) (i32.shl (local.get $more) (i32.sub (local.get $n) (local.get $extra)))) (i32.const 2)))
                (local.set $k (i32.const 0))
                (loop $next
                  (local.set $v (v128.load offset=REST align=4 (i32.and (local.get $k) (i32.const 1023))))
                  (local.set $v (v128.bitselect (i32x4.add (local.get $v) (i32x4.splat (local.get $e))) (local.get $was)
                    (v128.and (i32x4.le_u (v128.and (local.get $v) (v128.const i32x4 0x3f00 0x3f00 0x3f00 0x3f00)) (local.get $most))
                              (i32x4.ge_u (local.get $v) (local.get $least)))))
                  (i32.store offset=LTAB (local.get $p) (i32x4.extract_lane 0 (local.get $v)))
                  (i32.store offset=LTAB (local.tee $p (i32.add (local.get $p) (local.get $gap))) (i32x4.extract_lane 1 (local.get $v)))
                  (i32.store offset=LTAB (local.tee $p (i32.add (local.get $p) (local.get $gap))) (i32x4.extract_lane 2 (local.get $v)))
                  (i32.store offset=LTAB (local.tee $p (i32.add (local.get $p) (local.get $gap))) (i32x4.extract_lane 3 (local.get $v)))
                  (local.set $p (i32.add (local.get $p) (local.get $gap)))
                  (br_if $next (i32.lt_u (local.tee $k (i32.add (local.get $k) (i32.const 16))) (local.get $end))))
                (local.set $len (i32.add (local.get $len) (i32.const 1)))
                (br_if $each (i32.lt_u (local.tee $more (i32.add (local.get $more) (i32.const 1))) (i32.shl (i32.const 1) (local.get $extra)))))
              (local.set $n (i32.sub (local.get $n) (local.get $extra)))))))
      ;; $after
      (local.set $p (i32.shr_u (i32.const 0x80000000) (i32.clz (i32.xor (local.get $huff) (i32.sub (i32.shl (i32.const 1) (local.get $n)) (i32.const 1))))))
      (local.set $huff (i32.or (i32.and (local.get $huff) (i32.sub (local.get $p) (i32.const 1))) (local.get $p)))
      (br_if $code (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (global.get $ncoded)))))
    (global.set $long (i32.gt_u (local.get $often) (i32.const MANY))))

  ;; The next symbol's entry from the table at LTAB or DTAB, or 0 if $avail
  ;; bits do not settle it. The bits above $avail read as zero, so the entry
  ;; found may belong to another code; it is right exactly when its codes are no
  ;; longer than $avail. Of two literals only the first is returned.
  (func $decode (param $t i32) (param $bits i32) (param $avail i32) (result i32)
    (local $e i32) (local $n i32) (local $root i32)
    (local.set $root (select (i32.const DROOT) (i32.const LROOT) (i32.eq (local.get $t) (i32.const DTAB))))
    (local.set $e (i32.load (i32.add (local.get $t) (i32.shl
      (i32.and (local.get $bits) (select (i32.const 255) (global.get $lmask) (i32.eq (local.get $t) (i32.const DTAB)))) (i32.const 2)))))
    (if (i32.eq (i32.shr_u (local.get $e) (i32.const 24)) (i32.const 0xFD))
      (then
        (local.set $e (i32.load (i32.add (local.get $t) (i32.shl (i32.add
          (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0x1fff))
          (i32.and (i32.shr_u (local.get $bits) (local.get $root))
                   (i32.sub (i32.shl (i32.const 1) (i32.and (i32.shr_u (local.get $e) (i32.const 21)) (i32.const 7))) (i32.const 1)))) (i32.const 2)))))))
    (if (i32.and (local.get $e) (i32.const LITERAL))
      (then
        (if (i32.gt_u (local.get $e) (i32.const 2*ONE))
          (then (local.set $e (i32.or (i32.and (local.get $e) (i32.const 0xff40)) (i32.load8_u offset=LENS (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 255)))))))
        (local.set $n (i32.and (local.get $e) (i32.const 63))))
      (else (local.set $n (i32.sub (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 63)) (i32.const 2)))))
    (select (local.get $e) (i32.const 0) (i32.le_u (local.get $n) (local.get $avail))))

  ;; the length or distance that $bb and the entry $e say; $t is LBASE or DBASE
  (func $value (param $t i32) (param $bb i64) (param $e i32) (result i32)
    (local.set $t (i32.add (local.get $t) (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255))))
    (i32.add (i32.load (local.get $t)) (i32.and (call $from (local.get $bb) (local.get $e)) (i32.load offset=4 (local.get $t)))))

  ;; $bb from bit $e >> 8 on, less the 2 that entries have added there
  (func $from (param $bb i64) (param $e i32) (result i32)
    (i32.wrap_i64 (i64.shr_u (i64.shl (local.get $bb) (i64.const 2)) (i64.extend_i32_u (i32.shr_u (local.get $e) (i32.const 8))))))

  ;; Extra bits of the $i-th length or distance: one more every 2^$group
  ;; symbols, after the first two groups.
  (func $extra (param $i i32) (param $group i32) (result i32)
    (i32.sub (i32.shr_u (local.get $i) (local.get $group)) (i32.ne (i32.shr_u (local.get $i) (local.get $group)) (i32.const 0))))

  ;; Tables that never change. Runs once per instance.
  (func $init
    (local $i i32) (local $j i32) (local $c i32)
    ;; CRC[0][i], then CRC[k][i] from CRC[k-1][i]
    (loop $next
      (local.set $c (local.get $i))
      (local.set $j (i32.const 8))
      (loop $bit
        (local.set $c (i32.xor (i32.shr_u (local.get $c) (i32.const 1))
          (i32.and (i32.const 0xEDB88320) (i32.sub (i32.const 0) (i32.and (local.get $c) (i32.const 1))))))
        (br_if $bit (local.tee $j (i32.sub (local.get $j) (i32.const 1)))))
      (i32.store offset=CRC (i32.shl (local.get $i) (i32.const 2)) (local.get $c))
      ;; the first 256 literal entries, and code lengths up to 15, are their own value
      (i32.store offset=LSYM (i32.shl (local.get $i) (i32.const 2))
        (i32.or (i32.shl (local.get $i) (i32.const 8)) (i32.const LITERAL+ONE)))
      (if (i32.lt_u (local.get $i) (i32.const 16))
        (then (i32.store offset=CSYM (i32.shl (local.get $i) (i32.const 2)) (i32.or (i32.const 0x80200) (i32.shl (local.get $i) (i32.const 14))))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 256))))
    (loop $next
      (i32.store offset=CRC (i32.shl (local.get $i) (i32.const 2))
        (call $crcbyte (i32.load offset=CRC-1024 (i32.shl (local.get $i) (i32.const 2))) (i32.const 0)))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 2048))))
    ;; code lengths 16: copy the last 3..6 times; 17, 18: 3..10, 11..138 zeros
    (i32.store (i32.const CSYM+64) (i32.const 0x01980202+REPEAT))
    (i32.store (i32.const CSYM+68) (i32.const 0x03980203))
    (i32.store (i32.const CSYM+72) (i32.const 0x3FD80207))
    ;; 256 ends the block; 257..284 are lengths from 3; 285 is length 258
    (i32.store (i32.const LSYM+1024) (i32.const END+0x200))
    (local.set $i (i32.const 0))
    (local.set $c (i32.const 3))
    (loop $next
      (local.set $j (call $extra (local.get $i) (i32.const 2)))
      (i32.store offset=LSYM+1028 (i32.shl (local.get $i) (i32.const 2)) (i32.or (i32.or (local.get $j) (i32.const LENGTH+0x200)) (i32.shl (local.get $i) (i32.const 19))))
      (i32.store offset=LBASE (i32.shl (local.get $i) (i32.const 3)) (local.get $c))
      (i32.store offset=LBASE+4 (i32.shl (local.get $i) (i32.const 3)) (i32.sub (i32.shl (i32.const 1) (local.get $j)) (i32.const 1)))
      (local.set $c (i32.add (local.get $c) (i32.shl (i32.const 1) (local.get $j))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 28))))
    (i32.store (i32.const LSYM+1140) (i32.const LENGTH+0x200+28*0x80000))
    (i32.store (i32.const LBASE+224) (i32.const 258))
    (i32.store (i32.const LSYM+1144) (i32.const INVALID+0x200))
    (i32.store (i32.const LSYM+1148) (i32.const INVALID+0x200))
    (local.set $i (i32.const 0))
    (local.set $c (i32.const 1))
    (loop $next
      (local.set $j (call $extra (local.get $i) (i32.const 1)))
      (i32.store offset=DSYM (i32.shl (local.get $i) (i32.const 2)) (i32.or (i32.or (local.get $j) (i32.const 0x200)) (i32.shl (local.get $i) (i32.const 19))))
      (i32.store offset=DBASE (i32.shl (local.get $i) (i32.const 3)) (i32.add (local.get $c) (i32.const PLACE)))
      (i32.store offset=DBASE+4 (i32.shl (local.get $i) (i32.const 3)) (i32.sub (i32.shl (i32.const 1) (local.get $j)) (i32.const 1)))
      (local.set $c (i32.add (local.get $c) (i32.shl (i32.const 1) (local.get $j))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 30))))
    (i32.store (i32.const DSYM+120) (i32.const INVALID+0x200))
    (i32.store (i32.const DSYM+124) (i32.const INVALID+0x200))
    ;; PERM and STEP, for matches at distances 1..15
    (local.set $i (i32.const 16))
    (loop $next
      (i32.store8 offset=PERM (local.get $i) (i32.rem_u (i32.and (local.get $i) (i32.const 15)) (local.tee $j (i32.shr_u (local.get $i) (i32.const 4)))))
      (i32.store8 offset=STEP (local.get $j) (i32.sub (i32.const 16) (i32.rem_u (i32.const 16) (local.get $j))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 256))))
    ;; the fixed code: lengths 8, 9, 7, 8, and 32 distances of length 5
    (memory.fill (i32.const LENS) (i32.const 8) (i32.const 288))
    (memory.fill (i32.const LENS+144) (i32.const 9) (i32.const 112))
    (memory.fill (i32.const LENS+256) (i32.const 7) (i32.const 24))
    (drop (call $build (i32.const LENS) (i32.const 288) (i32.const FLTAB) (i32.const LROOT) (i32.const LSYM)))
    (memory.fill (i32.const LENS) (i32.const 5) (i32.const 32))
    (drop (call $build (i32.const LENS) (i32.const 32) (i32.const FDTAB) (i32.const DROOT) (i32.const DSYM))))
  (start $init)

  ;; ==== 5. the decoder ====================================================

  ;; Begin a stream at the current input position.
  ;;   $limit  most output bytes allowed; Infinity for no limit
  ;;   $crcin  1: keep a CRC-32 of the consumed input, continuing from $crc
  ;; E_USAGE, and no change, for an unknown format.
  (func (export "start") (param $fmt i32) (param $limit f64) (param $crcin i32) (param $crc i32) (result i32)
    (if (i32.gt_u (local.get $fmt) (i32.const RAW)) (then (return (i32.const E_USAGE))))
    (global.set $err (i32.const 0))
    (global.set $fmt (local.get $fmt))
    (global.set $limit (i64.trunc_sat_f64_u (local.get $limit)))
    (global.set $crcin (local.get $crcin))
    (global.set $icrc (local.get $crc))
    (global.set $st (local.get $fmt))
    (global.set $need (select (i32.const 3) (i32.const 16) (i32.eq (local.get $fmt) (i32.const RAW))))
    (global.set $check (i32.eqz (local.get $fmt)))   ;; Adler-32 starts at 1, CRC-32 at 0
    (global.set $bb (i64.const 0))
    (global.set $bc (i32.const 0))
    (global.set $wp (i32.const WB))
    (global.set $ck (i32.const WB))
    (global.set $tin (i64.const 0))
    (global.set $tout (i64.const 0))
    (call $report (i32.const WB))
    (i32.const 0))

  ;; Bring $check and $tout up to $wp.
  (func $account (param $wp i32)
    (local $n i32)
    (local.set $n (i32.sub (local.get $wp) (global.get $ck)))
    (if (i32.eq (global.get $fmt) (i32.const ZLIB))
      (then (global.set $check (call $adler32 (global.get $check) (global.get $ck) (local.get $n)))))
    (if (i32.eq (global.get $fmt) (i32.const GZIP))
      (then (global.set $check (call $crc32 (global.get $check) (global.get $ck) (local.get $n)))))
    (global.set $tout (i64.add (global.get $tout) (i64.extend_i32_u (local.get $n))))
    (global.set $ck (local.get $wp)))

  ;; What the host reads after a step:
  ;;   +0  u32 start and +4 end of unread input
  ;;   +8  u32 start and +12 end of this step's output
  ;;   +16 u64 input consumed   +24 u64 output produced, by this stream
  ;;   +32 u32 CRC-32 of the consumed input   +36 u32 check of the output
  (func $report (param $out i32)
    (call $cursor)
    (i32.store (i32.const RES+8) (local.get $out))
    (i32.store (i32.const RES+12) (global.get $wp))
    (i64.store (i32.const RES+16) (global.get $tin))
    (i64.store (i32.const RES+24) (global.get $tout))
    (i32.store (i32.const RES+32) (global.get $icrc))
    (i32.store (i32.const RES+36) (global.get $check)))

  ;; the low $n bytes of $w into the gzip header's CRC
  (func $header (param $w i64) (param $n i32)
    (loop $next
      (global.set $ghcrc (call $crcbyte (global.get $ghcrc) (i32.wrap_i64 (local.get $w))))
      (local.set $w (i64.shr_u (local.get $w) (i64.const 8)))
      (br_if $next (local.tee $n (i32.sub (local.get $n) (i32.const 1))))))

  ;; The fast loop: decode while 8 input bytes and FASTOUT bytes of room are left.
  ;; A function of its own, without calls in its loop, so that its variables stay in registers.
  ;; $lastip and $lastwp are the last positions where a round may start.
  ;; $bb, $bc, $ip and $wp come and go in the globals. Returns 0 if a guard
  ;; stopped it, 1 at the end of the block, or an error. The output limit is not
  ;; looked at.
  ;;
  ;; Whether a literal or a match comes next cannot be foreseen, and to guess wrong
  ;; costs as much as to decode two entries. So both are the same here: 32 bytes
  ;; are copied to $wp, and $wp goes on by as many as count. A match has them
  ;; at its distance, and literals have theirs in the table: bytes 1 and 2 of their
  ;; entry. $src is less by PLACE than where they are, which for literals is $at,
  ;; the offset of the entry. That saves an addition for each: DBASE has it in.
  ;; For literals the distance is computed from nonsense, and not used.
  ;;
  ;; What is not so simple has more than 32 in byte 3, and goes to $rare. Nothing of
  ;; that entry is done by then.
  ;;
  ;; Everything waits for one chain: an entry says how many bits to drop, and what is
  ;; next then says which entry follows. So that comes first, in as few
  ;; instructions as it can: shifts look at the low six bits of their count alone, so the count
  ;; is the whole entry, and it is taken off $bc as a whole as well. Only the low six
  ;; bits of $bc mean anything in the loop. The order of the rest is one in which V8
  ;; keeps nearly all of it in registers.
  ;;
  ;; $bb is filled up for every other entry. $bc then says 56 to 63 bits, but all
  ;; 64 are good: those above are the same input that the next load brings
  ;; again. An entry takes at most 12 + 13, or a length alone 20 and its distance 28. So after
  ;; two there are still the 12 to look up the next one, before filling up.
  ;;
  ;; $bb and $bc have two more bits than elsewhere, at the low end and without
  ;; meaning. The code then begins at bit 2, and $bb and-ed with a mask is already
  ;; the offset of an entry.
  ;;
  ;; There are three of these functions. $fast can do everything. $fastw is for tables of
  ;; 2^LWIDE entries, so its mask is a constant, and for a $wp with WHIST bytes of output
  ;; behind it, so no distance can be too far. $fastl is the same but for what its straight
  ;; path takes: matches of up to 64 bytes. That is slower, unless a block has many of them.
  ;; $step chooses, and tests/rounds.test.js checks that they differ in nothing else.
  (func $fast (param $lastip i32) (param $lastwp i32) (result i32)
    (local $bb i64) (local $bc i32) (local $ip i32) (local $wp i32) (local $e i32) (local $at i32) (local $next i32) (local $then i32) (local $was i64)
    (local $mask i32) (local $n i32) (local $slot i32) (local $src i32) (local $len i32) (local $end i32) (local $d i32) (local $rc i32) (local $v v128)
    (local.set $bb (i64.shl (global.get $bb) (i64.const 2)))
    (local.set $bc (i32.add (global.get $bc) (i32.const 2)))
    (local.set $ip (global.get $ip))
    (local.set $wp (global.get $wp))
    (local.set $mask (i32.shl (global.get $lmask) (i32.const 2)))
    ;; fill, and look up the first entry
    (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
    (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3))))
    (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
    (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
    (block $leave
    (block $far
     (loop $round
      (br_if $leave (i32.gt_u (local.get $ip) (local.get $lastip)))
      (br_if $leave (i32.gt_u (local.get $wp) (local.get $lastwp)))
      (block $rare
        (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
        (local.set $ip (i32.add (local.get $ip) (i32.and (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3)) (i32.const 7))))
        (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (br_if $far (i32.lt_u (i32.sub (local.get $src) (i32.const WB-WHIST-PLACE)) (i32.const WHIST)))   ;; I4
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        ;;
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (br_if $far (i32.lt_u (i32.sub (local.get $src) (i32.const WB-WHIST-PLACE)) (i32.const WHIST)))   ;; I4
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        (br_if $round (i32.gt_u (local.get $ip) (local.get $lastip)))
        (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
        (local.set $ip (i32.add (local.get $ip) (i32.and (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3)) (i32.const 7))))
        (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (br_if $far (i32.lt_u (i32.sub (local.get $src) (i32.const WB-WHIST-PLACE)) (i32.const WHIST)))   ;; I4
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        ;;
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (br_if $far (i32.lt_u (i32.sub (local.get $src) (i32.const WB-WHIST-PLACE)) (i32.const WHIST)))   ;; I4
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        (br $round))
      (local.set $was (local.get $bb))
      (local.set $bc (i32.and (local.get $bc) (i32.const 63)))
      (local.set $n (i32.and (local.get $e) (i32.const 63)))
      (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
      (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
      (if (i32.lt_u (local.get $e) (i32.const LENGTH))
        (then ;; a match of more than 32 bytes; $join has seen to it that its distance is at least 16
          (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
          (local.set $d (i32.and (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))) (i32.load16_u offset=DBASE+4 (local.get $slot))))
          (local.set $src (i32.sub (i32.sub (local.get $wp) (i32.load16_u offset=DBASE (local.get $slot))) (local.get $d)))
          (local.set $len (i32.shr_u (local.get $e) (i32.const 24)))
          (br_if $far (i32.lt_u (local.get $src) (i32.const WB-PLACE)))   ;; I4
          (local.set $end (i32.add (i32.add (local.get $wp) (local.get $len)) (i32.mul (i32.gt_u (local.get $len) (i32.const 226)) (i32.const 31))))
          (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
          (loop $chunk
            (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
            (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
            (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
            (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
            (local.set $src (i32.add (local.get $src) (i32.const 64)))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 64))) (local.get $end))))
          (local.set $wp (local.get $end))
          (br $round)))
      (if (i32.ge_u (local.get $e) (i32.const ELSEWHERE))
        (then
          (if (i32.lt_u (local.get $e) (i32.const END))
            (then ;; the second level
              (local.set $e (i32.load offset=LTAB (i32.shl (i32.add
                (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0x1fff))
                (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.const LROOT+2)))
                         (i32.sub (i32.shl (i32.const 1) (i32.and (i32.shr_u (local.get $e) (i32.const 21)) (i32.const 7))) (i32.const 1)))) (i32.const 2))))
              (local.set $n (i32.and (local.get $e) (i32.const 63)))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
              (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
              (if (i32.and (local.get $e) (i32.const LITERAL))
                (then
                  (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 8)))
                  (local.set $wp (i32.add (local.get $wp) (i32.const 1)))
                  (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
                  (br $round)))))
          (if (i32.ge_u (local.get $e) (i32.const END))
            (then
              (local.set $rc (select (i32.const 1) (i32.const E_LCODE) (i32.lt_u (local.get $e) (i32.const INVALID))))
              (br $leave)))))
      ;; A length alone. $end: where the match ends
      (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
      (local.set $end (i32.add (i32.add (local.get $wp) (i32.load offset=LBASE (local.get $slot)))
        (i32.and (i32.wrap_i64 (i64.shr_u (local.get $was) (i64.extend_i32_u (i32.shr_u (local.get $e) (i32.const 8))))) (i32.load offset=LBASE+4 (local.get $slot)))))
      ;; 28 bits for the distance, 12 to look up what follows it, and the 2 below
      (if (i32.lt_u (local.get $bc) (i32.const 42))
        (then
          (if (i32.gt_u (local.get $ip) (local.get $lastip))
            (then ;; undo the length, for the careful path to do again
              (local.set $bb (local.get $was))
              (local.set $bc (i32.add (local.get $bc) (local.get $n)))
              (br $leave)))
          (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
          (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3))))
          (local.set $bc (i32.or (local.get $bc) (i32.const 56)))))
      (local.set $e (i32.load offset=DTAB (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 1020))))
      (if (i32.ge_u (local.get $e) (i32.const ELSEWHERE))
        (then
          (if (i32.ge_u (local.get $e) (i32.const INVALID)) (then (local.set $rc (i32.const E_DCODE)) (br $leave)))
          ;; the second level; it has no INVALID entries: only the fixed code has the symbols 30 and 31, and a code with a gap has one bit
          (local.set $e (i32.load offset=DTAB (i32.shl (i32.add
              (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0x1fff))
              (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.const DROOT+2)))
                       (i32.sub (i32.shl (i32.const 1) (i32.and (i32.shr_u (local.get $e) (i32.const 21)) (i32.const 7))) (i32.const 1)))) (i32.const 2))))))
      (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
      (local.set $src (i32.sub (i32.sub (local.get $wp) (i32.load offset=DBASE (local.get $slot)))
        (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.extend_i32_u (i32.shr_u (local.get $e) (i32.const 8))))) (i32.load offset=DBASE+4 (local.get $slot)))))
      (br_if $far (i32.lt_u (local.get $src) (i32.const WB-PLACE)))   ;; I4
      (local.set $n (i32.and (local.get $e) (i32.const 63)))
      (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
      (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
      ;; at least 12 bits are left, enough to look up the next code
      (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)))))
      ;; Copy 64 bytes at a time. The last store may run up to 63 bytes past
      ;; $end; FASTOUT leaves room for that.
      (if (i32.ge_u (local.tee $d (i32.sub (i32.sub (local.get $wp) (local.get $src)) (i32.const PLACE))) (i32.const 16))
        (then
          (loop $chunk
            (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
            (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
            (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
            (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
            (local.set $src (i32.add (local.get $src) (i32.const 64)))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 64))) (local.get $end)))))
        (else
          ;; The match overlaps its own output, so it repeats its first $d
          ;; bytes. Spread them over 16 bytes with PERM and advance by a
          ;; multiple of $d, to stay in phase.
          (local.set $v (i8x16.swizzle (v128.load offset=PLACE align=1 (local.get $src))
                                       (v128.load offset=PERM (i32.shl (local.get $d) (i32.const 4)))))
          (local.set $d (i32.load8_u offset=STEP (local.get $d)))
          (loop $chunk
            (v128.store align=1 (local.get $wp) (local.get $v))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (local.get $d))) (local.get $end))))))
      (local.set $wp (local.get $end))
      (br $round)))
    (local.set $rc (i32.const E_FAR)))
    (global.set $bc (i32.sub (i32.and (local.get $bc) (i32.const 63)) (i32.const 2)))
    (global.set $bb (call $low (i64.shr_u (local.get $bb) (i64.const 2)) (global.get $bc)))   ;; I3
    (global.set $ip (local.get $ip))
    (global.set $wp (local.get $wp))
    (local.get $rc))

  (func $fastw (param $lastip i32) (param $lastwp i32) (result i32)
    (local $bb i64) (local $bc i32) (local $ip i32) (local $wp i32) (local $e i32) (local $at i32) (local $next i32) (local $then i32) (local $was i64)
    (local $n i32) (local $slot i32) (local $src i32) (local $len i32) (local $end i32) (local $d i32) (local $rc i32) (local $v v128)
    (local.set $bb (i64.shl (global.get $bb) (i64.const 2)))
    (local.set $bc (i32.add (global.get $bc) (i32.const 2)))
    (local.set $ip (global.get $ip))
    (local.set $wp (global.get $wp))
    ;; fill, and look up the first entry
    (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
    (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3))))
    (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
    (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
    (block $leave
     (loop $round
      (br_if $leave (i32.gt_u (local.get $ip) (local.get $lastip)))
      (br_if $leave (i32.gt_u (local.get $wp) (local.get $lastwp)))
      (block $rare
        (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
        (local.set $ip (i32.add (local.get $ip) (i32.and (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3)) (i32.const 7))))
        (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        ;;
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        (br_if $round (i32.gt_u (local.get $ip) (local.get $lastip)))
        (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
        (local.set $ip (i32.add (local.get $ip) (i32.and (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3)) (i32.const 7))))
        (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        ;;
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 32*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        (br $round))
      (local.set $was (local.get $bb))
      (local.set $bc (i32.and (local.get $bc) (i32.const 63)))
      (local.set $n (i32.and (local.get $e) (i32.const 63)))
      (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
      (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
      (if (i32.lt_u (local.get $e) (i32.const LENGTH))
        (then ;; a match of more than 32 bytes; $join has seen to it that its distance is at least 16
          (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
          (local.set $d (i32.and (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))) (i32.load16_u offset=DBASE+4 (local.get $slot))))
          (local.set $src (i32.sub (i32.sub (local.get $wp) (i32.load16_u offset=DBASE (local.get $slot))) (local.get $d)))
          (local.set $len (i32.shr_u (local.get $e) (i32.const 24)))
          (local.set $end (i32.add (i32.add (local.get $wp) (local.get $len)) (i32.mul (i32.gt_u (local.get $len) (i32.const 226)) (i32.const 31))))
          (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
          (loop $chunk
            (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
            (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
            (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
            (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
            (local.set $src (i32.add (local.get $src) (i32.const 64)))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 64))) (local.get $end))))
          (local.set $wp (local.get $end))
          (br $round)))
      (if (i32.ge_u (local.get $e) (i32.const ELSEWHERE))
        (then
          (if (i32.lt_u (local.get $e) (i32.const END))
            (then ;; the second level
              (local.set $e (i32.load offset=LTAB (i32.shl (i32.add
                (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0x1fff))
                (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.const LROOT+2)))
                         (i32.sub (i32.shl (i32.const 1) (i32.and (i32.shr_u (local.get $e) (i32.const 21)) (i32.const 7))) (i32.const 1)))) (i32.const 2))))
              (local.set $n (i32.and (local.get $e) (i32.const 63)))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
              (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
              (if (i32.and (local.get $e) (i32.const LITERAL))
                (then
                  (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 8)))
                  (local.set $wp (i32.add (local.get $wp) (i32.const 1)))
                  (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
                  (br $round)))))
          (if (i32.ge_u (local.get $e) (i32.const END))
            (then
              (local.set $rc (i32.const 1))   ;; it has no INVALID entries: $join has made it, for a code without a gap
              (br $leave)))))
      ;; A length alone. $end: where the match ends
      (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
      (local.set $end (i32.add (i32.add (local.get $wp) (i32.load offset=LBASE (local.get $slot)))
        (i32.and (i32.wrap_i64 (i64.shr_u (local.get $was) (i64.extend_i32_u (i32.shr_u (local.get $e) (i32.const 8))))) (i32.load offset=LBASE+4 (local.get $slot)))))
      ;; 28 bits for the distance, 12 to look up what follows it, and the 2 below
      (if (i32.lt_u (local.get $bc) (i32.const 42))
        (then
          (if (i32.gt_u (local.get $ip) (local.get $lastip))
            (then ;; undo the length, for the careful path to do again
              (local.set $bb (local.get $was))
              (local.set $bc (i32.add (local.get $bc) (local.get $n)))
              (br $leave)))
          (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
          (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3))))
          (local.set $bc (i32.or (local.get $bc) (i32.const 56)))))
      (local.set $e (i32.load offset=DTAB (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 1020))))
      (if (i32.ge_u (local.get $e) (i32.const ELSEWHERE))
        (then
          (if (i32.ge_u (local.get $e) (i32.const INVALID)) (then (local.set $rc (i32.const E_DCODE)) (br $leave)))
          ;; the second level; it has no INVALID entries: only the fixed code has the symbols 30 and 31, and a code with a gap has one bit
          (local.set $e (i32.load offset=DTAB (i32.shl (i32.add
              (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0x1fff))
              (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.const DROOT+2)))
                       (i32.sub (i32.shl (i32.const 1) (i32.and (i32.shr_u (local.get $e) (i32.const 21)) (i32.const 7))) (i32.const 1)))) (i32.const 2))))))
      (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
      (local.set $src (i32.sub (i32.sub (local.get $wp) (i32.load offset=DBASE (local.get $slot)))
        (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.extend_i32_u (i32.shr_u (local.get $e) (i32.const 8))))) (i32.load offset=DBASE+4 (local.get $slot)))))
      (local.set $n (i32.and (local.get $e) (i32.const 63)))
      (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
      (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
      ;; at least 12 bits are left, enough to look up the next code
      (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
      ;; Copy 64 bytes at a time. The last store may run up to 63 bytes past
      ;; $end; FASTOUT leaves room for that.
      (if (i32.ge_u (local.tee $d (i32.sub (i32.sub (local.get $wp) (local.get $src)) (i32.const PLACE))) (i32.const 16))
        (then
          (loop $chunk
            (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
            (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
            (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
            (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
            (local.set $src (i32.add (local.get $src) (i32.const 64)))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 64))) (local.get $end)))))
        (else
          ;; The match overlaps its own output, so it repeats its first $d
          ;; bytes. Spread them over 16 bytes with PERM and advance by a
          ;; multiple of $d, to stay in phase.
          (local.set $v (i8x16.swizzle (v128.load offset=PLACE align=1 (local.get $src))
                                       (v128.load offset=PERM (i32.shl (local.get $d) (i32.const 4)))))
          (local.set $d (i32.load8_u offset=STEP (local.get $d)))
          (loop $chunk
            (v128.store align=1 (local.get $wp) (local.get $v))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (local.get $d))) (local.get $end))))))
      (local.set $wp (local.get $end))
      (br $round)))
    (global.set $bc (i32.sub (i32.and (local.get $bc) (i32.const 63)) (i32.const 2)))
    (global.set $bb (call $low (i64.shr_u (local.get $bb) (i64.const 2)) (global.get $bc)))   ;; I3
    (global.set $ip (local.get $ip))
    (global.set $wp (local.get $wp))
    (local.get $rc))

  (func $fastl (param $lastip i32) (param $lastwp i32) (result i32)
    (local $bb i64) (local $bc i32) (local $ip i32) (local $wp i32) (local $e i32) (local $at i32) (local $next i32) (local $then i32) (local $was i64)
    (local $n i32) (local $slot i32) (local $src i32) (local $len i32) (local $end i32) (local $d i32) (local $rc i32) (local $v v128)
    (local.set $bb (i64.shl (global.get $bb) (i64.const 2)))
    (local.set $bc (i32.add (global.get $bc) (i32.const 2)))
    (local.set $ip (global.get $ip))
    (local.set $wp (global.get $wp))
    ;; fill, and look up the first entry
    (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
    (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3))))
    (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
    (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
    (block $leave
     (loop $round
      (br_if $leave (i32.gt_u (local.get $ip) (local.get $lastip)))
      (br_if $leave (i32.gt_u (local.get $wp) (local.get $lastwp)))
      (block $rare
        (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
        (local.set $ip (i32.add (local.get $ip) (i32.and (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3)) (i32.const 7))))
        (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 64*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
        (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        ;;
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 64*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
        (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        (br_if $round (i32.gt_u (local.get $ip) (local.get $lastip)))
        (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
        (local.set $ip (i32.add (local.get $ip) (i32.and (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3)) (i32.const 7))))
        (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 64*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
        (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        ;;
        (br_if $rare (i32.gt_u (local.get $e) (i32.const 64*ONE+0xffffff)))
        (local.set $was (local.get $bb))
        (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $e))))
        (local.set $next (i32.load offset=LTAB (local.tee $then (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
        (local.set $bc (i32.sub (local.get $bc) (local.get $e)))
        (local.set $d (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))))
        (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
        (local.set $src (i32.sub (local.get $wp) (i32.add (i32.and (local.get $d) (i32.load16_u offset=DBASE+4 (local.get $slot))) (i32.load16_u offset=DBASE (local.get $slot)))))
        (local.set $src (select (local.get $at) (local.get $src) (i32.and (local.get $e) (i32.const LITERAL))))
        (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
        (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
        (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
        (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
        (local.set $wp (i32.add (local.get $wp) (i32.shr_u (local.get $e) (i32.const 24))))
        (local.set $at (local.get $then))
        (local.set $e (local.get $next))
        (br $round))
      (local.set $was (local.get $bb))
      (local.set $bc (i32.and (local.get $bc) (i32.const 63)))
      (local.set $n (i32.and (local.get $e) (i32.const 63)))
      (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
      (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
      (if (i32.lt_u (local.get $e) (i32.const LENGTH))
        (then ;; a match of more than 32 bytes; $join has seen to it that its distance is at least 16
          (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
          (local.set $d (i32.and (i32.shr_u (i32.wrap_i64 (local.get $was)) (i32.shr_u (local.get $e) (i32.const 8))) (i32.load16_u offset=DBASE+4 (local.get $slot))))
          (local.set $src (i32.sub (i32.sub (local.get $wp) (i32.load16_u offset=DBASE (local.get $slot))) (local.get $d)))
          (local.set $len (i32.shr_u (local.get $e) (i32.const 24)))
          (local.set $end (i32.add (i32.add (local.get $wp) (local.get $len)) (i32.mul (i32.gt_u (local.get $len) (i32.const 226)) (i32.const 31))))
          (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
          (loop $chunk
            (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
            (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
            (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
            (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
            (local.set $src (i32.add (local.get $src) (i32.const 64)))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 64))) (local.get $end))))
          (local.set $wp (local.get $end))
          (br $round)))
      (if (i32.ge_u (local.get $e) (i32.const ELSEWHERE))
        (then
          (if (i32.lt_u (local.get $e) (i32.const END))
            (then ;; the second level
              (local.set $e (i32.load offset=LTAB (i32.shl (i32.add
                (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0x1fff))
                (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.const LROOT+2)))
                         (i32.sub (i32.shl (i32.const 1) (i32.and (i32.shr_u (local.get $e) (i32.const 21)) (i32.const 7))) (i32.const 1)))) (i32.const 2))))
              (local.set $n (i32.and (local.get $e) (i32.const 63)))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
              (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
              (if (i32.and (local.get $e) (i32.const LITERAL))
                (then
                  (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 8)))
                  (local.set $wp (i32.add (local.get $wp) (i32.const 1)))
                  (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
                  (br $round)))))
          (if (i32.ge_u (local.get $e) (i32.const END))
            (then
              (local.set $rc (i32.const 1))   ;; it has no INVALID entries: $join has made it, for a code without a gap
              (br $leave)))))
      ;; A length alone. $end: where the match ends
      (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
      (local.set $end (i32.add (i32.add (local.get $wp) (i32.load offset=LBASE (local.get $slot)))
        (i32.and (i32.wrap_i64 (i64.shr_u (local.get $was) (i64.extend_i32_u (i32.shr_u (local.get $e) (i32.const 8))))) (i32.load offset=LBASE+4 (local.get $slot)))))
      ;; 28 bits for the distance, 12 to look up what follows it, and the 2 below
      (if (i32.lt_u (local.get $bc) (i32.const 42))
        (then
          (if (i32.gt_u (local.get $ip) (local.get $lastip))
            (then ;; undo the length, for the careful path to do again
              (local.set $bb (local.get $was))
              (local.set $bc (i32.add (local.get $bc) (local.get $n)))
              (br $leave)))
          (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
          (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.xor (local.get $bc) (i32.const 63)) (i32.const 3))))
          (local.set $bc (i32.or (local.get $bc) (i32.const 56)))))
      (local.set $e (i32.load offset=DTAB (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 1020))))
      (if (i32.ge_u (local.get $e) (i32.const ELSEWHERE))
        (then
          (if (i32.ge_u (local.get $e) (i32.const INVALID)) (then (local.set $rc (i32.const E_DCODE)) (br $leave)))
          ;; the second level; it has no INVALID entries: only the fixed code has the symbols 30 and 31, and a code with a gap has one bit
          (local.set $e (i32.load offset=DTAB (i32.shl (i32.add
              (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0x1fff))
              (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.const DROOT+2)))
                       (i32.sub (i32.shl (i32.const 1) (i32.and (i32.shr_u (local.get $e) (i32.const 21)) (i32.const 7))) (i32.const 1)))) (i32.const 2))))))
      (local.set $slot (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)))
      (local.set $src (i32.sub (i32.sub (local.get $wp) (i32.load offset=DBASE (local.get $slot)))
        (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.extend_i32_u (i32.shr_u (local.get $e) (i32.const 8))))) (i32.load offset=DBASE+4 (local.get $slot)))))
      (local.set $n (i32.and (local.get $e) (i32.const 63)))
      (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
      (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
      ;; at least 12 bits are left, enough to look up the next code
      (local.set $e (i32.load offset=LTAB (local.tee $at (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 4*LFIRST-4)))))
      ;; Copy 64 bytes at a time. The last store may run up to 63 bytes past
      ;; $end; FASTOUT leaves room for that.
      (if (i32.ge_u (local.tee $d (i32.sub (i32.sub (local.get $wp) (local.get $src)) (i32.const PLACE))) (i32.const 16))
        (then
          (loop $chunk
            (v128.store align=1 (local.get $wp) (v128.load offset=PLACE align=1 (local.get $src)))
            (v128.store offset=16 align=1 (local.get $wp) (v128.load offset=PLACE+16 align=1 (local.get $src)))
            (v128.store offset=32 align=1 (local.get $wp) (v128.load offset=PLACE+32 align=1 (local.get $src)))
            (v128.store offset=48 align=1 (local.get $wp) (v128.load offset=PLACE+48 align=1 (local.get $src)))
            (local.set $src (i32.add (local.get $src) (i32.const 64)))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 64))) (local.get $end)))))
        (else
          ;; The match overlaps its own output, so it repeats its first $d
          ;; bytes. Spread them over 16 bytes with PERM and advance by a
          ;; multiple of $d, to stay in phase.
          (local.set $v (i8x16.swizzle (v128.load offset=PLACE align=1 (local.get $src))
                                       (v128.load offset=PERM (i32.shl (local.get $d) (i32.const 4)))))
          (local.set $d (i32.load8_u offset=STEP (local.get $d)))
          (loop $chunk
            (v128.store align=1 (local.get $wp) (local.get $v))
            (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (local.get $d))) (local.get $end))))))
      (local.set $wp (local.get $end))
      (br $round)))
    (global.set $bc (i32.sub (i32.and (local.get $bc) (i32.const 63)) (i32.const 2)))
    (global.set $bb (call $low (i64.shr_u (local.get $bb) (i64.const 2)) (global.get $bc)))   ;; I3
    (global.set $ip (local.get $ip))
    (global.set $wp (local.get $wp))
    (local.get $rc))

  ;; Read code lengths until there are $nall. $bb, $bc and $ip come and go in
  ;; the globals. Returns 0 at the end, a number of bits if it needs that many
  ;; to go on, or E_REPEAT.
  ;;
  ;; Every symbol is a run: of one length, or of 3 and more copies of the last
  ;; one or of zero. That leaves no branch to mispredict. A run is written 16
  ;; bytes at a time. It is refused if it would pass $nall, so at most the 15
  ;; bytes behind that are written too, and nobody looks at them.
  (func $lengths (param $iend i32) (result i32)
    (local $bb i64) (local $bc i32) (local $ip i32) (local $e i32) (local $n i32) (local $have i32) (local $to i32) (local $all i32) (local $v v128) (local $rc i32)
    (local.set $bb (global.get $bb))
    (local.set $bc (global.get $bc))
    (local.set $ip (global.get $ip))
    (local.set $have (global.get $have))
    (local.set $all (global.get $nall))
    (loop $next
      (if (i32.and (i32.lt_u (local.get $bc) (i32.const 14)) (i32.le_u (i32.add (local.get $ip) (i32.const 8)) (local.get $iend)))
        (then ;; to 56..63 bits
          (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
          (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.sub (i32.const 63) (local.get $bc)) (i32.const 3))))
          (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
          (local.set $bb (call $low (local.get $bb) (local.get $bc)))))
      ;; no code here is longer than the root, so no entry leads to another table
      (local.set $e (i32.load offset=CODES (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 127)) (i32.const 2))))
      (local.set $n (i32.and (local.get $e) (i32.const 63)))
      (if (i32.lt_u (local.get $bc) (local.get $n))
        (then ;; if not even the code is there, the entry may be a wrong guess: ask for one bit
          (local.set $rc (select (local.get $n) (i32.add (local.get $bc) (i32.const 1))
            (i32.ge_u (i32.add (local.get $bc) (i32.const 2)) (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 63))))))
        (else
          ;; after the run
          (local.set $to (i32.add (local.get $have) (i32.add (i32.and (i32.shr_u (local.get $e) (i32.const 19)) (i32.const 15))
            (i32.and (call $from (local.get $bb) (local.get $e)) (i32.shr_u (local.get $e) (i32.const 23))))))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
          (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
          ;; too many, or a copy of the last one when there is none
          (if (i32.or (i32.gt_u (local.get $to) (local.get $all))
                      (i32.gt_u (i32.and (local.get $e) (i32.const REPEAT)) (i32.shl (local.get $have) (i32.const 18))))
            (then (local.set $rc (i32.const E_REPEAT)))
            (else
              (local.set $v (i8x16.splat (select (i32.load8_u offset=LENS-1 (local.get $have))
                                                 (i32.and (i32.shr_u (local.get $e) (i32.const 14)) (i32.const 15))
                                                 (i32.and (local.get $e) (i32.const REPEAT)))))
              (loop $more
                (v128.store offset=LENS align=1 (local.get $have) (local.get $v))
                (br_if $more (i32.lt_u (local.tee $have (i32.add (local.get $have) (i32.const 16))) (local.get $to))))
              (br_if $next (i32.lt_u (local.tee $have (local.get $to)) (local.get $all))))))))
    (global.set $bb (local.get $bb))
    (global.set $bc (local.get $bc))
    (global.set $ip (local.get $ip))
    (global.set $have (local.get $have))
    (local.get $rc))

  ;; One bounded piece of work: consumes at most $budget input bytes, writes
  ;; at most $budget output bytes (0 stands for 2^28), and returns DONE, NEED,
  ;; MORE or an error. The output is [$wp on entry, $wp on return), and stays
  ;; put until the next call.
  ;;
  ;; What holds throughout, and keeps every access in its region:
  ;;   I1  IN <= $ip <= $iend <= IN_END
  ;;   I2  WB <= $wp <= $stop <= $oend <= $wend outside the fast loop
  ;;   I3  bits of $bb at and above $bc are zero outside the fast loop
  ;;   I4  a match starts at $wp - $dist >= WB: that is checked when the
  ;;       distance is known, and a slide leaves 32 KiB, the largest distance
  ;;   I5  a round of the fast loop starts with $ip <= $iend - 8 and
  ;;       $wp <= $oend - FASTOUT
  (func $step (export "step") (param $budget i32) (result i32)
    (local $bb i64) (local $bc i32) (local $ip i32) (local $iend i32) (local $ip0 i32)
    (local $wp i32) (local $wp0 i32) (local $oend i32) (local $stop i32) (local $limit i32)
    (local $st i32) (local $need i32) (local $drop i32) (local $rc i32)
    (local $e i32) (local $n i32) (local $x i32)
    (local $cost i32) (local $room i64)

    (local.set $wp (global.get $wp))
    (if (i32.or (global.get $err) (i32.eq (global.get $st) (i32.const ST_DONE)))
      (then (call $report (local.get $wp)) (return (global.get $err))))
    ;; Slide. The host has taken the last output, and room < SLIDE means that
    ;; more than WHIST bytes are there, so the source lies behind the target.
    (if (i32.gt_u (local.get $wp) (i32.sub (global.get $wend) (i32.const SLIDE)))
      (then
        (memory.copy (i32.sub (global.get $wend) (i32.const WHIST+OUTCAP)) (i32.sub (local.get $wp) (i32.const WHIST)) (i32.const WHIST))
        (local.set $wp (i32.sub (global.get $wend) (i32.const OUTCAP)))
        (global.set $ck (local.get $wp))))
    (local.set $wp0 (local.get $wp))
    (local.set $budget (i32.add (call $min (i32.sub (local.get $budget) (i32.const 1)) (i32.const 0xfffffff)) (i32.const 1)))
    (local.set $oend (call $min (i32.add (local.get $wp) (local.get $budget)) (global.get $wend)))
    ;; $limit: where the output limit falls, if within reach
    (local.set $limit (i32.const -1))
    (if (i64.lt_u (local.tee $room (i64.sub (global.get $limit) (global.get $tout))) (i64.const 0x10000000))
      (then (local.set $limit (i32.add (local.get $wp) (i32.wrap_i64 (local.get $room))))))
    (local.set $stop (call $min (local.get $oend) (local.get $limit)))
    (local.set $ip0 (local.tee $ip (global.get $ip)))
    (local.set $iend (call $min (i32.add (local.get $ip) (local.get $budget)) (global.get $iend)))
    (local.set $bb (global.get $bb))
    (local.set $bc (global.get $bc))
    (local.set $st (global.get $st))
    (local.set $need (global.get $need))

    (block $save
     (block $out
      (block $fail
       (block $full
        (block $empty
        ;; A state finds $need bits in $bb and $need = $drop = 0. It says what
        ;; comes next by setting $st, $need, and $drop, the bits it used, and
        ;; branches here.
        (loop $run
          (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $drop))))
          (local.set $bc (i32.sub (local.get $bc) (local.get $drop)))
          (local.set $drop (i32.const 0))
          (if (i32.lt_u (local.get $bc) (local.get $need))
            (then
              (if (i32.le_u (i32.add (local.get $ip) (i32.const 8)) (local.get $iend))
                (then
                  ;; Fill up to 56..63 bits at once. Whole bytes that turn out
                  ;; not to be needed are handed back at the end of the step.
                  (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
                  (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.sub (i32.const 63) (local.get $bc)) (i32.const 3))))
                  (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
                  (local.set $bb (call $low (local.get $bb) (local.get $bc))))
                (else
                  (loop $byte
                    (br_if $empty (i32.eq (local.get $ip) (local.get $iend)))
                    (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load8_u (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
                    (local.set $ip (i32.add (local.get $ip) (i32.const 1)))
                    (br_if $byte (i32.lt_u (local.tee $bc (i32.add (local.get $bc) (i32.const 8))) (local.get $need))))))))
          (local.set $need (i32.const 0))
          (local.set $e (i32.wrap_i64 (local.get $bb)))   ;; the next 32 bits, for every state

          (block $done (block $gsize (block $check (block $endblk (block $match (block $far (block $dist (block $symbol
          (block $lens (block $clens (block $counts (block $stored (block $slen
          (block $ghcrc (block $gtext (block $gextra (block $gxlen (block $gnext (block $gtime
          (block $block (block $ghead (block $zhead
            (br_table $zhead $ghead $block $gtime $gnext $gxlen $gextra $gtext $ghcrc
                      $slen $stored $counts $clens $lens $symbol $dist $match $endblk $check $gsize $done
                      (local.get $st)))

          ;; ---- $zhead: CMF, FLG (16 bits) ----
          (local.set $rc (i32.const E_HEADER))
          (br_if $fail (i32.ne (i32.and (local.get $e) (i32.const 0x8f)) (i32.const 8)))   ;; deflate, window <= 32 KiB
          (br_if $fail (i32.rem_u (i32.or (i32.shl (i32.and (local.get $e) (i32.const 255)) (i32.const 8))
                                          (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 255))) (i32.const 31)))
          (if (i32.and (local.get $e) (i32.const 0x2000))
            (then ;; preset dictionary: like zlib, read its id before giving up
              (local.set $need (i32.const 48))
              (br_if $run (i32.lt_u (local.get $bc) (i32.const 48)))
              (local.set $rc (i32.const E_DICT))
              (br $fail)))
          (local.set $drop (i32.const 16))
          (local.set $st (i32.const ST_BLOCK)) (local.set $need (i32.const 3))
          (br $run))

          ;; ---- $ghead: magic (16 bits), then method and flags (16 more) ----
          (local.set $rc (i32.const E_HEADER))
          (br_if $fail (i32.ne (i32.and (local.get $e) (i32.const 0xffff)) (i32.const 0x8b1f)))
          (local.set $need (i32.const 32))
          (br_if $run (i32.lt_u (local.get $bc) (i32.const 32)))
          (br_if $fail (i32.ne (i32.and (local.get $e) (i32.const 0xe0ff0000)) (i32.const 0x80000)))   ;; deflate, no unknown flag
          (global.set $gflag (i32.shr_u (local.get $e) (i32.const 24)))
          (global.set $ghcrc (i32.const -1))
          (call $header (local.get $bb) (i32.const 4))
          (local.set $drop (i32.const 32))
          (local.set $st (i32.const ST_GTIME)) (local.set $need (i32.const 48))
          (br $run))

          ;; ---- $block: BFINAL, BTYPE (3 bits) ----
          ;; Each block counts as BLOCKCOST more bytes of input. When that uses up the
          ;; budget the step ends here, unless this is its first block, so every
          ;; step gets somewhere.
          (if (local.get $cost)
            (then
              (local.set $need (i32.const 3))
              (local.set $rc (i32.const MORE))
              (br_if $out (i32.gt_u (i32.add (local.get $cost) (i32.sub (local.get $ip) (local.get $ip0))) (local.get $budget)))
              (local.set $need (i32.const 0))
              ;; What the blocks count for is not left for the rest of the step to read,
              ;; but for an eighth of the budget: a few blocks are what any stream has.
              (local.set $iend (call $min (local.get $iend) (i32.add (local.get $ip0)
                (i32.sub (i32.add (local.get $budget) (i32.shr_u (local.get $budget) (i32.const 3))) (local.get $cost)))))))
          (local.set $cost (i32.add (local.get $cost) (i32.const BLOCKCOST)))
          (global.set $last (i32.and (local.get $e) (i32.const 1)))
          (local.set $drop (i32.const 3))
          (block $dynamic (block $fixed (block $raw
            (br_table $raw $fixed $dynamic $dynamic (local.tee $x (i32.and (i32.shr_u (local.get $e) (i32.const 1)) (i32.const 3)))))
            ;; stored: skip to the byte boundary, then LEN and NLEN
            (local.set $drop (i32.add (i32.const 3) (i32.and (i32.sub (local.get $bc) (i32.const 3)) (i32.const 7))))
            (local.set $st (i32.const ST_SLEN)) (local.set $need (i32.const 32))
            (br $run))
            (if (i32.eqz (global.get $fixed))
              (then
                (memory.copy (i32.const LTAB) (i32.const FLTAB) (i32.const 2048))
                (memory.copy (i32.const DTAB) (i32.const FDTAB) (i32.const 1024))
                (global.set $lmask (i32.const 511))
                (global.set $trial (i32.const 0))
                (global.set $fixed (i32.const 1))))
            (local.set $st (i32.const ST_SYMBOL))
            (br $run))
          (local.set $rc (i32.const E_BTYPE))
          (br_if $fail (i32.eq (local.get $x) (i32.const 3)))
          (local.set $st (i32.const ST_COUNTS)) (local.set $need (i32.const 14))
          (br $run))

          ;; ---- $gtime: MTIME, XFL, OS (48 bits), not used ----
          (call $header (local.get $bb) (i32.const 6))
          (local.set $drop (i32.const 48))
          (local.set $st (i32.const ST_GNEXT))
          (br $run))

          ;; ---- $gnext: which optional part comes next? ----
          ;; FEXTRA 4, FNAME 8, FCOMMENT 16, FHCRC 2, in this order. Each flag
          ;; is cleared when its part begins. FTEXT 1 needs nothing.
          (local.set $x (global.get $gflag))
          (if (i32.and (local.get $x) (i32.const 4))
            (then
              (global.set $gflag (i32.and (local.get $x) (i32.const 0x1b)))
              (local.set $st (i32.const ST_GXLEN)) (local.set $need (i32.const 16))
              (br $run)))
          (if (i32.and (local.get $x) (i32.const 24))
            (then
              (global.set $gflag (i32.and (local.get $x) (select (i32.const 0x13) (i32.const 3) (i32.and (local.get $x) (i32.const 8)))))
              (local.set $st (i32.const ST_GTEXT)) (local.set $need (i32.const 8))
              (br $run)))
          (if (i32.and (local.get $x) (i32.const 2))
            (then
              (global.set $gflag (i32.const 0))
              (local.set $st (i32.const ST_GHCRC)) (local.set $need (i32.const 16))
              (br $run)))
          (local.set $st (i32.const ST_BLOCK)) (local.set $need (i32.const 3))
          (br $run))

          ;; ---- $gxlen: length of FEXTRA (16 bits) ----
          (global.set $left (i32.and (local.get $e) (i32.const 0xffff)))
          (call $header (local.get $bb) (i32.const 2))
          (local.set $drop (i32.const 16))
          (local.set $st (i32.const ST_GEXTRA)) (local.set $need (i32.shl (i32.ne (global.get $left) (i32.const 0)) (i32.const 3)))
          (br $run))

          ;; ---- $gextra: skip $left bytes (8 bits each) ----
          (if (i32.eqz (global.get $left)) (then (local.set $st (i32.const ST_GNEXT)) (br $run)))
          (global.set $left (i32.sub (global.get $left) (i32.const 1)))
          (call $header (local.get $bb) (i32.const 1))
          (local.set $drop (i32.const 8)) (local.set $need (i32.shl (i32.ne (global.get $left) (i32.const 0)) (i32.const 3)))
          (br $run))

          ;; ---- $gtext: skip a zero-terminated name or comment (8 bits each) ----
          (call $header (local.get $bb) (i32.const 1))
          (local.set $drop (i32.const 8))
          (if (i32.and (local.get $e) (i32.const 255))
            (then (local.set $need (i32.const 8)))
            (else (local.set $st (i32.const ST_GNEXT))))
          (br $run))

          ;; ---- $ghcrc: low half of the header's CRC-32 (16 bits) ----
          (local.set $rc (i32.const E_HEADER))
          (br_if $fail (i32.and (i32.xor (i32.xor (local.get $e) (global.get $ghcrc)) (i32.const -1)) (i32.const 0xffff)))
          (local.set $drop (i32.const 16))
          (local.set $st (i32.const ST_GNEXT))
          (br $run))

          ;; ---- $slen: LEN and its complement (32 bits) ----
          (global.set $left (i32.and (local.get $e) (i32.const 0xffff)))
          (local.set $rc (i32.const E_STORED))
          (br_if $fail (i32.ne (i32.xor (global.get $left) (i32.const 0xffff)) (i32.shr_u (local.get $e) (i32.const 16))))
          ;; The data is copied from the input region, so give back the whole
          ;; bytes behind these 32 bits. They were read by this call, by the
          ;; argument at $out.
          (local.set $ip (i32.sub (local.get $ip) (i32.shr_u (i32.sub (local.get $bc) (i32.const 32)) (i32.const 3))))
          (local.set $bb (i64.const 0))
          (local.set $bc (i32.const 0))
          (local.set $st (i32.const ST_STORED))
          (br $run))

          ;; ---- $stored: copy $left bytes from the input region ----
          (if (i32.eqz (global.get $left)) (then (local.set $st (i32.const ST_ENDBLK)) (br $run)))
          (br_if $empty (i32.eq (local.get $ip) (local.get $iend)))
          (br_if $full (i32.eq (local.get $wp) (local.get $stop)))
          (local.set $n (call $min (global.get $left)
            (call $min (i32.sub (local.get $iend) (local.get $ip)) (i32.sub (local.get $stop) (local.get $wp)))))
          (memory.copy (local.get $wp) (local.get $ip) (local.get $n))
          (local.set $wp (i32.add (local.get $wp) (local.get $n)))
          (local.set $ip (i32.add (local.get $ip) (local.get $n)))
          (global.set $left (i32.sub (global.get $left) (local.get $n)))
          (br $run))

          ;; ---- $counts: HLIT, HDIST, HCLEN (14 bits) ----
          (global.set $nlen (i32.add (i32.and (local.get $e) (i32.const 31)) (i32.const 257)))
          (local.set $n (i32.add (i32.and (i32.shr_u (local.get $e) (i32.const 5)) (i32.const 31)) (i32.const 1)))
          (local.set $rc (i32.const E_COUNTS))
          (br_if $fail (i32.or (i32.gt_u (global.get $nlen) (i32.const 286)) (i32.gt_u (local.get $n) (i32.const 30))))
          (global.set $nall (i32.add (global.get $nlen) (local.get $n)))
          (global.set $ncode (i32.add (i32.and (i32.shr_u (local.get $e) (i32.const 10)) (i32.const 15)) (i32.const 4)))
          (global.set $have (i32.const 0))
          (memory.fill (i32.const CLENS) (i32.const 0) (i32.const 19))
          (local.set $drop (i32.const 14))
          (local.set $st (i32.const ST_CLENS)) (local.set $need (i32.const 3))
          (br $run))

          ;; ---- $clens: lengths of the code-length code (3 bits each) ----
          ;; $have < $ncode <= 19, so ORDER[$have] exists, and it is <= 18.
          (loop $next
            (i32.store8 offset=CLENS (i32.load8_u offset=ORDER (global.get $have)) (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 7)))
            (local.set $bb (i64.shr_u (local.get $bb) (i64.const 3)))
            (local.set $bc (i32.sub (local.get $bc) (i32.const 3)))
            (global.set $have (i32.add (global.get $have) (i32.const 1)))
            (if (i32.lt_u (global.get $have) (global.get $ncode))
              (then
                (br_if $next (i32.ge_u (local.get $bc) (i32.const 3)))
                (local.set $need (i32.const 3))
                (br $run))))
          (local.set $rc (i32.const E_CODES))
          (br_if $fail (i32.lt_s (call $build (i32.const CLENS) (i32.const 19) (i32.const CODES) (i32.const 7) (i32.const CSYM)) (i32.const 0)))
          (global.set $have (i32.const 0))
          (local.set $st (i32.const ST_LENS))
          (br $run))

          ;; ---- $lens: the code lengths themselves, run-length coded ----
          (global.set $bb (local.get $bb))
          (global.set $bc (local.get $bc))
          (global.set $ip (local.get $ip))
          (local.set $rc (call $lengths (local.get $iend)))
          (local.set $bb (global.get $bb))
          (local.set $bc (global.get $bc))
          (local.set $ip (global.get $ip))
          (br_if $fail (i32.lt_s (local.get $rc) (i32.const 0)))
          (if (local.get $rc) (then (local.set $need (local.get $rc)) (br $run)))
          (local.set $rc (i32.const E_NOEND))
          (br_if $fail (i32.eqz (i32.load8_u (i32.const LENS+256))))
          (local.set $rc (i32.const E_LENS))
          (global.set $fixed (i32.const 0))
          (global.set $trial (select (i32.const TRIAL) (i32.const LONGTRIAL)
            (i32.and (i32.ge_u (i32.sub (local.get $iend) (local.get $ip)) (i32.const ENOUGH))
                     (i64.ge_u (local.get $room) (i64.const LONGTRIAL)))))
          (local.set $x (call $build (i32.const LENS) (global.get $nlen) (i32.const LTAB) (i32.const LROOT) (i32.const LSYM)))
          (br_if $fail (i32.lt_s (local.get $x) (i32.const 0)))
          (global.set $lmask (local.get $x))
          (local.set $rc (i32.const E_DISTS))
          (br_if $fail (i32.lt_s (call $build (i32.add (i32.const LENS) (global.get $nlen)) (i32.sub (global.get $nall) (global.get $nlen))
                                              (i32.const DTAB) (i32.const DROOT) (i32.const DSYM)) (i32.const 0)))
          (local.set $st (i32.const ST_SYMBOL))
          (br $run))

          ;; ---- $symbol: a literal, a length, or the end of the block ----
          (if (i32.and (i32.and (i32.le_u (i32.add (local.get $ip) (i32.const 8)) (local.get $iend))
                                (i32.le_u (i32.add (local.get $wp) (i32.const FASTOUT)) (local.get $oend)))
                       (i32.lt_u (local.get $bc) (i32.const 62)))   ;; room for the two bits $fast adds
           (then
            (global.set $bb (local.get $bb))
            (global.set $bc (local.get $bc))
            (global.set $ip (local.get $ip))
            (global.set $wp (local.get $wp))
            (local.set $x (i32.sub (local.get $oend) (i32.const FASTOUT)))
            (if (global.get $trial) (then (local.set $x (call $min (local.get $x) (i32.add (local.get $wp) (global.get $trial))))))
            (local.set $n (i32.sub (local.get $iend) (i32.const 8)))
            (if (i32.and (i32.eq (global.get $lmask) (i32.const LFIRST-1)) (i32.ge_u (local.get $wp) (i32.const WB+WHIST)))
              (then
                (if (global.get $long)
                  (then (local.set $rc (call $fastl (local.get $n) (local.get $x))))
                  (else (local.set $rc (call $fastw (local.get $n) (local.get $x))))))
              (else (local.set $rc (call $fast (local.get $n) (local.get $x)))))
            (local.set $bb (global.get $bb))
            (local.set $bc (global.get $bc))
            (local.set $ip (global.get $ip))
            (if (global.get $trial)
              (then
                (local.set $n (i32.sub (global.get $wp) (local.get $wp)))
                (if (i32.lt_u (local.get $n) (global.get $trial))
                  (then (global.set $trial (i32.sub (global.get $trial) (local.get $n))))
                  (else
                    (global.set $trial (i32.const 0))
                    (call $join (select (i32.const LWIDE) (i32.const LROOT) (i32.ge_u (i32.sub (local.get $iend) (local.get $ip)) (i32.const PLENTY))))
                    (local.set $cost (i32.add (local.get $cost) (i32.const 2*BLOCKCOST)))))))
            (local.set $wp (global.get $wp))
            (if (i32.gt_u (local.get $wp) (local.get $limit))
              (then (local.set $wp (local.get $limit)) (local.set $rc (i32.const E_LIMIT))))
            (br_if $fail (i32.lt_s (local.get $rc) (i32.const 0)))
            ;; At the end of a block, or stopped by one of the two guards: then
            ;; this state runs again, and now takes the careful path.
            (if (local.get $rc) (then (local.set $st (i32.const ST_ENDBLK))))
            (br $run)))

          ;; If $fast has no room because this is the end of memory, not of the budget, the
          ;; rest is for the next step: that slides first, $wp is far enough for it, and is fast again.
          (local.set $rc (i32.const MORE))
          (br_if $out (i32.gt_u (local.get $wp) (i32.sub (global.get $wend) (i32.const FASTOUT))))

          ;; careful path: one symbol, or a match, using only bits that are really there
          (local.set $e (call $decode (i32.const LTAB) (local.get $e) (local.get $bc)))
          (if (i32.eqz (local.get $e)) (then (local.set $need (i32.add (local.get $bc) (i32.const 1))) (br $run)))
          (local.set $n (i32.and (local.get $e) (i32.const 63)))
          (if (i32.and (local.get $e) (i32.const LITERAL))
            (then
              (br_if $full (i32.eq (local.get $wp) (local.get $stop)))
              (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 8)))
              (local.set $wp (i32.add (local.get $wp) (i32.const 1)))
              (local.set $drop (local.get $n))
              (br $run)))
          (local.set $rc (i32.const E_LCODE))
          (br_if $fail (i32.ge_u (local.get $e) (i32.const INVALID)))
          (if (i32.gt_u (local.get $n) (local.get $bc)) (then (local.set $need (local.get $n)) (br $run)))
          (if (i32.ge_u (local.get $e) (i32.const LENGTH))
            (then
              (global.set $left (call $value (i32.const LBASE) (local.get $bb) (local.get $e)))
              (local.set $st (select (i32.const ST_DIST) (i32.const ST_ENDBLK) (i32.lt_u (local.get $e) (i32.const END))))
              (local.set $drop (local.get $n))
              (br $run)))
          (global.set $left (i32.shr_u (local.get $e) (i32.const 24)))
          (if (i32.eq (global.get $left) (i32.const 227)) (then (global.set $left (i32.const 258))))
          (br $far))

          ;; ---- $dist: the distance that follows a length ----
          (local.set $e (call $decode (i32.const DTAB) (local.get $e) (local.get $bc)))
          (if (i32.eqz (local.get $e)) (then (local.set $need (i32.add (local.get $bc) (i32.const 1))) (br $run)))
          (local.set $rc (i32.const E_DCODE))
          (br_if $fail (i32.ge_u (local.get $e) (i32.const INVALID)))
          (local.set $n (i32.and (local.get $e) (i32.const 63)))
          (if (i32.gt_u (local.get $n) (local.get $bc)) (then (local.set $need (local.get $n)) (br $run)))
          )
          ;; both ways here have the entry of a distance, and all its bits
          (global.set $dist (i32.sub (call $value (i32.const DBASE) (local.get $bb) (local.get $e)) (i32.const PLACE)))
          (local.set $rc (i32.const E_FAR))
          (br_if $fail (i32.gt_u (global.get $dist) (i32.sub (local.get $wp) (i32.const WB))))   ;; I4
          (local.set $drop (local.get $n))
          (local.set $st (i32.const ST_MATCH))
          (br $run))

          ;; ---- $match: copy $left bytes, as far as there is room ----
          (br_if $full (i32.eq (local.get $wp) (local.get $stop)))
          (loop $next
            (i32.store8 (local.get $wp) (i32.load8_u (i32.sub (local.get $wp) (global.get $dist))))
            (local.set $wp (i32.add (local.get $wp) (i32.const 1)))
            (global.set $left (i32.sub (global.get $left) (i32.const 1)))
            (br_if $next (i32.and (i32.ne (global.get $left) (i32.const 0)) (i32.lt_u (local.get $wp) (local.get $stop)))))
          (if (i32.eqz (global.get $left)) (then (local.set $st (i32.const ST_SYMBOL))))
          (br $run))

          ;; ---- $endblk: the next block, or the trailer ----
          (local.set $st (i32.const ST_BLOCK)) (local.set $need (i32.const 3))
          (br_if $run (i32.eqz (global.get $last)))
          (local.set $drop (i32.and (local.get $bc) (i32.const 7)))   ;; to the byte boundary
          (local.set $st (i32.const ST_CHECK)) (local.set $need (i32.const 32))
          (br_if $run (i32.ne (global.get $fmt) (i32.const RAW)))
          (local.set $st (i32.const ST_DONE)) (local.set $need (i32.const 0))
          (br $run))

          ;; ---- $check: Adler-32, big-endian, or CRC-32 (32 bits) ----
          (call $account (local.get $wp))
          (if (i32.eq (global.get $fmt) (i32.const ZLIB))
            (then (local.set $e (i32.or (i32.rotr (i32.and (local.get $e) (i32.const 0x00ff00ff)) (i32.const 8))
                                        (i32.rotl (i32.and (local.get $e) (i32.const 0xff00ff00)) (i32.const 8))))))
          (local.set $rc (i32.const E_CHECK))
          (br_if $fail (i32.ne (local.get $e) (global.get $check)))
          (local.set $drop (i32.const 32))
          (local.set $st (i32.const ST_GSIZE)) (local.set $need (i32.const 32))
          (br_if $run (i32.eq (global.get $fmt) (i32.const GZIP)))
          (local.set $st (i32.const ST_DONE)) (local.set $need (i32.const 0))
          (br $run))

          ;; ---- $gsize: gzip's output length, mod 2^32 (32 bits) ----
          (local.set $rc (i32.const E_SIZE))
          (br_if $fail (i32.ne (local.get $e) (i32.wrap_i64 (global.get $tout))))
          (local.set $drop (i32.const 32))
          (local.set $st (i32.const ST_DONE))
          (br $run))

          ;; ---- $done ----
          (local.set $rc (i32.const DONE))
          (br $out)
         ))
        ;; $empty: no input, or none left in the budget. The item being read
        ;; needs more than all the bits there are, so nothing is handed back.
        (local.set $rc (select (i32.const NEED) (i32.const MORE) (i32.eq (local.get $iend) (global.get $iend))))
        (br $save))
       ;; $full: there is a byte to write, but $wp = $stop
       (local.set $rc (i32.const MORE))
       (br_if $out (i32.lt_u (local.get $wp) (local.get $limit)))
       (local.set $rc (i32.const E_LIMIT)))
      ;; $fail
      (global.set $err (local.get $rc)))
     ;; $out: hand whole unused bytes back, so that $ip is the exact position in
     ;; the stream. This call has read them: an earlier call left either less
     ;; than 8 bits, or part of an item that has used them up since. After an
     ;; error that item may be unfinished, hence the $min.
     (local.set $n (call $min (i32.shr_u (local.get $bc) (i32.const 3)) (i32.sub (local.get $ip) (local.get $ip0))))
     (local.set $ip (i32.sub (local.get $ip) (local.get $n)))
     (local.set $bc (i32.sub (local.get $bc) (i32.shl (local.get $n) (i32.const 3))))
     (local.set $bb (call $low (local.get $bb) (local.get $bc))))
    ;; $save
    (global.set $bb (local.get $bb))
    (global.set $bc (local.get $bc))
    (global.set $st (local.get $st))
    (global.set $need (local.get $need))
    (global.set $ip (local.get $ip))
    (global.set $wp (local.get $wp))
    (call $account (local.get $wp))
    (local.set $n (i32.sub (local.get $ip) (local.get $ip0)))
    (global.set $tin (i64.add (global.get $tin) (i64.extend_i32_u (local.get $n))))
    (if (global.get $crcin)
      (then (global.set $icrc (call $crc32 (global.get $icrc) (local.get $ip0) (local.get $n)))))
    (call $report (local.get $wp0))
    (local.get $rc))
)
