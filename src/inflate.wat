;; zlibwasm: a streaming inflater for zlib (RFC 1950), raw deflate (RFC 1951)
;; and gzip (RFC 1952), written by hand.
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
;;   4. Huffman tables: build, slow, decode
;;   5. step: the decoder, one bounded piece of work per call
;;
;; ==== 1. constants ========================================================
;;
;; One linear memory of 3 pages. It cannot grow. Offsets are in bytes.
(@const PAGES     3)

;; A decoding table. $build fills it, $decode and the fast loop read it.
(@const T_COUNT   0)         ;; 16 x u16: number of codes of each length
(@const T_SYMS    32)        ;; up to 288 x u16: symbols sorted by (length, symbol)
(@const T_MASK    608)       ;; u32: index mask of the fast table
(@const T_FIRST   612)       ;; u32: first code of the shortest length not in the fast table,
(@const T_REST    616)       ;; u32: and where in memory its symbols start
(@const T_FAST    640)       ;; fast table: up to 1<<root entries
(@const LROOT     11)        ;; codes of up to 11 bits are decoded with one lookup,
(@const DROOT     8)         ;; distance codes of up to 8
(@const DIST      T_FAST+4*2048)      ;; size of a literal table, 2^LROOT entries
(@const PAIR      DIST+T_FAST+4*256)  ;; size of both, 2^DROOT more

;; 0x0000 is left unused, so that a stray null pointer is visible in tests.
(@const RES       0x40)      ;; results for the host, see $report:   40 bytes
(@const OFFS      0xA0)      ;; scratch of $build:                   16 x u16
(@const ORDER     0xC0)      ;; order of the code-length lengths:    19 bytes
(@const CSYM      0xE0)      ;; entries of the code-length symbols:  19 x u32
(@const LSYM      0x140)     ;; entries of the literals and lengths: 288 x u32
(@const DSYM      0x5C0)     ;; entries of the distance symbols:     32 x u32
(@const LENS      0x640)     ;; code lengths of the current block:   316 bytes
(@const CLENS     0x788)     ;; code-length lengths:                 19 bytes
(@const STEP      0x7B0)     ;; STEP[d] = largest multiple of d that is <= 16
(@const CRC       0x800)     ;; slice-by-8 CRC-32 tables:            8 x 256 x u32
(@const PERM      0x2800)    ;; PERM[d][i] = i mod d:                16 x 16 bytes
(@const CODES     0x2900)    ;; decoding table of the code-length code
(@const FIXED     0x2D80)    ;; decoding tables of the fixed code: literals, then
                             ;; distances at +DIST
(@const DYN       FIXED+PAIR) ;; the same for the current dynamic block
(@const IN        0x8000)    ;; input region: the host writes compressed bytes here
(@const IN_SIZE   0x10000)
(@const IN_END    IN+IN_SIZE)
(@const WB        IN_END)    ;; window and output, to the end of memory
(@const WHIST     32768)
(@const OUTCAP    65536)
(@const WLIMIT    WB+WHIST+OUTCAP)

;; Table entries, u32:
;;   bits 0..7    code length        bits 8..11   number of extra bits
;;   bits 12..15  kind, below        bits 16..31  value: byte, base length or distance
;; A zero entry means "longer than the fast table, ask $slow".
(@const LITERAL   0x1000)
(@const BASE      0x2000)
(@const END       0x4000)
(@const INVALID   0x8000)

;; The decoder keeps output linear: bytes go to $wp in WB..WLIMIT, and when
;; less than SLIDE bytes of room are left the last 32 KiB move down to WB.
(@const SLIDE     1024)
;; The fast loop runs while 8 input bytes and FASTOUT bytes of room are left.
;; One round writes at most 16 literals, a 258-byte match and 15 bytes past it.
(@const FASTOUT   296)
;; What a block counts for in a step's budget, on top of its bytes. The tables
;; of a dynamic block take as long to build as a kilobyte or two takes to
;; decode, and its header can be a dozen bytes. Without this the time of a step
;; would not follow its budget.
(@const BLOCKCOST 1024)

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
  (memory (export "memory") PAGES PAGES)
  (global (export "result") i32 (i32.const RES))

  (data (i32.const ORDER) "\10\11\12\00\08\07\09\06\0a\05\0b\04\0c\03\0d\02\0e\01\0f")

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
  (global $ck    (mut i32) (i32.const WB))        ;; output before it is in $check and $tout
  (global $ts    (mut i32) (i32.const FIXED))     ;; tables in use: FIXED or DYN
  (global $last  (mut i32) (i32.const 0))         ;; the current block is the last one
  (global $left  (mut i32) (i32.const 0))         ;; bytes left of a stored block, match or gzip field
  (global $dist  (mut i32) (i32.const 0))
  (global $nlen  (mut i32) (i32.const 0))         ;; dynamic block: literal/length codes,
  (global $nall  (mut i32) (i32.const 0))         ;;   those plus distance codes,
  (global $ncode (mut i32) (i32.const 0))         ;;   code-length codes,
  (global $have  (mut i32) (i32.const 0))         ;;   lengths read so far
  (global $gflag (mut i32) (i32.const 0))         ;; gzip: header parts still to come
  (global $ghcrc (mut i32) (i32.const 0))         ;; gzip: CRC-32 of the header, inverted

  ;; ==== 2. input region ===================================================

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

  ;; CRC-32 (reflected, polynomial 0xEDB88320) of [$p, $p+$len), eight bytes
  ;; at a time: CRC[k][b] is the CRC of byte b followed by k zero bytes.
  (func $crc32 (export "crc32") (param $crc i32) (param $p i32) (param $len i32) (result i32)
    (local $a i32) (local $b i32)
    (local.set $crc (i32.xor (local.get $crc) (i32.const -1)))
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
    (i32.xor (local.get $crc) (i32.const -1)))

  ;; one byte (the low one of $byte) into an inverted CRC
  (func $crcbyte (param $crc i32) (param $byte i32) (result i32)
    (i32.xor (i32.shr_u (local.get $crc) (i32.const 8))
      (i32.load offset=CRC (i32.shl (i32.and (i32.xor (local.get $crc) (local.get $byte)) (i32.const 255)) (i32.const 2)))))

  ;; Adler-32 of [$p, $p+$len): s1 = seed + sum of bytes, s2 = sum of all
  ;; the s1, both mod 65521. The modulo is taken once per block of at most
  ;; 5552 bytes, the most for which 255*n*(n+1)/2 + (n+1)*65520 < 2^32.
  ;; For the first k = 16*m bytes of a block, with groups j of 16 bytes b:
  ;;   s1' = s1 + sum b
  ;;   s2' = s2 + k*s1 + 16 * sum_j(bytes summed before group j) + sum_j sum_i (16-i)*b[j][i]
  ;; $vs is the running byte sum, $vp the sum of $vs before each group and
  ;; $vw the weighted sum, each spread over four lanes. Every partial sum is
  ;; at most the exact s2', so u32 lanes cannot wrap.
  (func $adler32 (export "adler32") (param $adler i32) (param $p i32) (param $len i32) (result i32)
    (local $s1 i32) (local $s2 i32) (local $n i32) (local $k i32) (local $end i32)
    (local $v v128) (local $vs v128) (local $vp v128) (local $vw v128) (local $lo v128) (local $hi v128)
    (local.set $s1 (i32.and (local.get $adler) (i32.const 0xffff)))
    (local.set $s2 (i32.shr_u (local.get $adler) (i32.const 16)))
    (block $done (loop $block
      (br_if $done (i32.eqz (local.get $len)))
      (local.set $n (call $min (local.get $len) (i32.const 5552)))
      (local.set $len (i32.sub (local.get $len) (local.get $n)))
      (if (local.tee $k (i32.and (local.get $n) (i32.const -16)))
        (then
          (local.set $n (i32.sub (local.get $n) (local.get $k)))
          (local.set $s2 (i32.add (local.get $s2) (i32.mul (local.get $s1) (local.get $k))))
          (local.set $vs (v128.const i64x2 0 0))
          (local.set $vp (local.get $vs))
          (local.set $vw (local.get $vs))
          (local.set $end (i32.add (local.get $p) (local.get $k)))
          (loop $group
            (local.set $v (v128.load align=1 (local.get $p)))
            (local.set $vp (i32x4.add (local.get $vp) (local.get $vs)))
            (local.set $lo (i16x8.extend_low_i8x16_u (local.get $v)))
            (local.set $hi (i16x8.extend_high_i8x16_u (local.get $v)))
            (local.set $vs (i32x4.add (local.get $vs)
              (i32x4.extadd_pairwise_i16x8_u (i16x8.add (local.get $lo) (local.get $hi)))))
            (local.set $vw (i32x4.add (local.get $vw) (i32x4.add
              (i32x4.dot_i16x8_s (local.get $lo) (v128.const i16x8 16 15 14 13 12 11 10 9))
              (i32x4.dot_i16x8_s (local.get $hi) (v128.const i16x8 8 7 6 5 4 3 2 1)))))
            (br_if $group (i32.lt_u (local.tee $p (i32.add (local.get $p) (i32.const 16))) (local.get $end))))
          (local.set $s1 (i32.add (local.get $s1) (call $hsum (local.get $vs))))
          (local.set $s2 (i32.add (local.get $s2)
            (i32.add (i32.shl (call $hsum (local.get $vp)) (i32.const 4)) (call $hsum (local.get $vw)))))))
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

  ;; Build the table at $t from $n code lengths (each 0..15) at $lens.
  ;; Returns 1 if they do not form a usable code, by zlib's rules: the code
  ;; must be complete, except that a set with no codes is allowed, and so is
  ;; a single code of length 1 (but not in the code-length code, root 7).
  ;;
  ;; The fast table has 2^r entries, r = min(root, longest code), indexed by
  ;; the next r bits. It grows by doubling: once the codes of length <= len
  ;; are in, the first 2^len entries are final, and copying them onto the
  ;; next 2^len repeats every shorter code with its period. So each code
  ;; costs one store, at its bit-reversed value $huff. Slots no code reaches
  ;; keep the first entry: 0 (longer code) or, in an allowed incomplete
  ;; code, INVALID.
  ;;
  ;; Bounds: T_SYMS gets one entry per used symbol, at most $n <= 288. $huff
  ;; has $len <= r bits, because the set is not over-subscribed.
  (func $build (param $lens i32) (param $n i32) (param $t i32) (param $root i32) (param $symtab i32) (result i32)
    (local $i i32) (local $len i32) (local $left i32) (local $p i32) (local $c i32) (local $huff i32)
    (local $syms i32) (local $incr i32) (local $size i32) (local $used i32) (local $x i32) (local $max i32) (local $first i32) (local $w i64)
    ;; Count the codes of each length. Eight zeros in a row, which dynamic
    ;; blocks are full of, are skipped at once. That load may reach 7 bytes
    ;; past the last length; what it finds there only decides between
    ;; stepping by 8 and by 1.
    (memory.fill (local.get $t) (i32.const 0) (i32.const 32))
    (loop $next
      (if (i64.eqz (local.tee $w (i64.load align=1 (i32.add (local.get $lens) (local.get $i)))))
        (then (local.set $i (i32.add (local.get $i) (i32.const 8))))
        (else
          (local.set $p (i32.add (local.get $t) (i32.shl (i32.and (i32.wrap_i64 (local.get $w)) (i32.const 15)) (i32.const 1))))
          (i32.store16 (local.get $p) (i32.add (i32.load16_u (local.get $p)) (i32.const 1)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))))
      (br_if $next (i32.lt_u (local.get $i) (local.get $n))))
    (i32.store16 (local.get $t) (i32.const 0))
    ;; $left: codes of length $len still free; below 0 the set is over-subscribed.
    ;; OFFS[len]: where the symbols of that length start in T_SYMS.
    (local.set $left (i32.const 1))
    (local.set $len (i32.const 1))
    (loop $next
      (local.set $x (i32.shl (local.get $len) (i32.const 1)))
      (i32.store16 offset=OFFS (local.get $x) (local.get $used))
      (local.set $c (i32.load16_u (i32.add (local.get $t) (local.get $x))))
      (local.set $used (i32.add (local.get $used) (local.get $c)))
      (if (local.get $c) (then (local.set $max (local.get $len))))
      (local.set $left (i32.sub (i32.shl (local.get $left) (i32.const 1)) (local.get $c)))
      (if (i32.lt_s (local.get $left) (i32.const 0)) (then (return (i32.const 1))))
      (br_if $next (i32.lt_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (i32.const 16))))
    (if (local.get $left) ;; incomplete: allowed only with no code, or one of length 1
      (then (if (i32.or (i32.ne (i32.load16_u offset=2 (local.get $t)) (local.get $used))
                        (i32.and (local.get $used) (i32.eq (local.get $root) (i32.const 7))))
        (then (return (i32.const 1))))))
    ;; sort the symbols by (length, symbol)
    (local.set $syms (i32.add (local.get $t) (i32.const T_SYMS)))
    (local.set $i (i32.const 0))
    (loop $next
      (if (i64.eqz (local.tee $w (i64.load align=1 (i32.add (local.get $lens) (local.get $i)))))
        (then (local.set $i (i32.add (local.get $i) (i32.const 8))))
        (else
          (if (local.tee $len (i32.and (i32.wrap_i64 (local.get $w)) (i32.const 15)))
            (then
              (local.set $p (i32.shl (local.get $len) (i32.const 1)))
              (local.set $x (i32.load16_u offset=OFFS (local.get $p)))
              (i32.store16 (i32.add (local.get $syms) (i32.shl (local.get $x) (i32.const 1))) (local.get $i))
              (i32.store16 offset=OFFS (local.get $p) (i32.add (local.get $x) (i32.const 1)))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))))
      (br_if $next (i32.lt_u (local.get $i) (local.get $n))))
    ;; fill the fast table
    (local.set $max (call $min (i32.add (local.get $max) (i32.eqz (local.get $max))) (local.get $root)))
    (i32.store offset=T_MASK (local.get $t) (i32.sub (i32.shl (i32.const 1) (local.get $max)) (i32.const 1)))
    (i32.store offset=T_FAST (local.get $t) (select (i32.const INVALID+1) (i32.const 0) (local.get $left)))
    (local.set $size (i32.const 4))
    (local.set $len (i32.const 1))
    (loop $length
      ;; double it, 16 bytes at a time; below that the store runs past the new
      ;; half into slots that are written later or never read
      (local.set $p (local.get $t))
      (local.set $x (i32.add (local.get $t) (local.get $size)))
      (loop $next
        (v128.store offset=T_FAST align=4 (i32.add (local.get $p) (local.get $size)) (v128.load offset=T_FAST align=4 (local.get $p)))
        (br_if $next (i32.lt_u (local.tee $p (i32.add (local.get $p) (i32.const 16))) (local.get $x))))
      (local.set $size (i32.shl (local.get $size) (i32.const 1)))
      (local.set $c (i32.load16_u (i32.add (local.get $t) (i32.shl (local.get $len) (i32.const 1)))))
      (local.set $first (i32.shl (i32.add (local.get $first) (local.get $c)) (i32.const 1)))
      (block $end (loop $code
        (br_if $end (i32.eqz (local.get $c)))
        (i32.store offset=T_FAST (i32.add (local.get $t) (i32.shl (local.get $huff) (i32.const 2)))
          (i32.or (local.get $len)
            (i32.load (i32.add (local.get $symtab) (i32.shl (i32.load16_u (local.get $syms)) (i32.const 2))))))
        (local.set $syms (i32.add (local.get $syms) (i32.const 2)))
        ;; next code, with its bits reversed: carry from the top bit downwards
        (local.set $incr (i32.shl (i32.const 1) (local.get $len)))
        (loop $carry
          (local.set $huff (i32.xor (local.get $huff) (local.tee $incr (i32.shr_u (local.get $incr) (i32.const 1)))))
          (br_if $carry (i32.gt_u (local.get $incr) (i32.and (local.get $huff) (local.get $incr)))))
        (local.set $c (i32.sub (local.get $c) (i32.const 1)))
        (br $code)))
      (br_if $length (i32.le_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (local.get $max))))
    (i32.store offset=T_FIRST (local.get $t) (local.get $first))
    (i32.store offset=T_REST (local.get $t) (local.get $syms))
    (i32.const 0))

  ;; A code longer than the fast table. Goes through the remaining lengths:
  ;; a code of length $len is the first of that length plus its rank among
  ;; them, which is also the rank of its symbol. Looks at the low $avail bits
  ;; of $bits. Returns an entry, or 0 if it needs more bits.
  (func $slow (param $t i32) (param $symtab i32) (param $bits i32) (param $avail i32) (result i32)
    (local $len i32) (local $first i32) (local $count i32) (local $syms i32) (local $rank i32)
    ;; codes come highest bit first: reverse the low 16 bits
    (local.set $bits (call $swap (call $swap (call $swap (call $swap (local.get $bits)
      (i32.const 1) (i32.const 0x5555)) (i32.const 2) (i32.const 0x3333)) (i32.const 4) (i32.const 0x0f0f)) (i32.const 8) (i32.const 0x00ff)))
    (local.set $len (i32.popcnt (i32.load offset=T_MASK (local.get $t))))
    (local.set $first (i32.load offset=T_FIRST (local.get $t)))
    (local.set $syms (i32.load offset=T_REST (local.get $t)))
    (loop $next
      (local.set $len (i32.add (local.get $len) (i32.const 1)))
      (if (i32.gt_u (local.get $len) (local.get $avail)) (then (return (i32.const 0))))
      (local.set $rank (i32.sub (i32.shr_u (local.get $bits) (i32.sub (i32.const 16) (local.get $len))) (local.get $first)))
      (local.set $count (i32.load16_u (i32.add (local.get $t) (i32.shl (local.get $len) (i32.const 1)))))
      (if (i32.lt_u (local.get $rank) (local.get $count))
        (then (return (i32.or (local.get $len) (i32.load (i32.add (local.get $symtab) (i32.shl
          (i32.load16_u (i32.add (local.get $syms) (i32.shl (local.get $rank) (i32.const 1)))) (i32.const 2))))))))
      (local.set $syms (i32.add (local.get $syms) (i32.shl (local.get $count) (i32.const 1))))
      (local.set $first (i32.shl (i32.add (local.get $first) (local.get $count)) (i32.const 1)))
      (br_if $next (i32.lt_u (local.get $len) (i32.const 15))))
    (i32.const INVALID+1))
  ;; exchange neighbouring groups of $n bits; $mask selects every other group
  (func $swap (param $x i32) (param $n i32) (param $mask i32) (result i32)
    (i32.or (i32.shl (i32.and (local.get $x) (local.get $mask)) (local.get $n))
            (i32.and (i32.shr_u (local.get $x) (local.get $n)) (local.get $mask))))

  ;; The next symbol's entry, or 0 if $avail bits do not settle it. The bits
  ;; above $avail read as zero, so the entry found may belong to another
  ;; code; it is right exactly when its length is <= $avail.
  (func $decode (param $t i32) (param $symtab i32) (param $bits i32) (param $avail i32) (result i32)
    (local $e i32)
    (if (i32.eqz (local.tee $e (i32.load offset=T_FAST (i32.add (local.get $t)
          (i32.shl (i32.and (local.get $bits) (i32.load offset=T_MASK (local.get $t))) (i32.const 2))))))
      (then (return (call $slow (local.get $t) (local.get $symtab) (local.get $bits) (local.get $avail)))))
    (select (local.get $e) (i32.const 0) (i32.le_u (i32.and (local.get $e) (i32.const 255)) (local.get $avail))))

  ;; value of entry $e plus its extra bits, which follow the code in $bits
  (func $value (param $e i32) (param $bits i64) (result i32)
    (i32.add (i32.shr_u (local.get $e) (i32.const 16))
      (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bits) (i64.extend_i32_u (i32.and (local.get $e) (i32.const 255)))))
               (i32.sub (i32.shl (i32.const 1) (call $extra (local.get $e))) (i32.const 1)))))
  (func $extra (param $e i32) (result i32)
    (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15)))

  ;; $n entries at $to for symbols whose base value starts at $base. The
  ;; extra bits go up by one every $group symbols, after the first two groups.
  (func $entries (param $to i32) (param $n i32) (param $base i32) (param $group i32)
    (local $i i32) (local $x i32)
    (loop $next
      (i32.store (local.get $to) (i32.or (i32.const BASE) (i32.or
        (i32.shl (local.get $base) (i32.const 16)) (i32.shl (local.get $x) (i32.const 8)))))
      (local.set $to (i32.add (local.get $to) (i32.const 4)))
      (local.set $base (i32.add (local.get $base) (i32.shl (i32.const 1) (local.get $x))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (local.set $x (i32.sub (i32.div_u (local.get $i) (local.get $group)) (i32.ge_u (local.get $i) (local.get $group))))
      (br_if $next (i32.lt_u (local.get $i) (local.get $n)))))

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
      ;; the first 256 literal entries, and the 19 code-length ones, are their own value
      (i32.store offset=LSYM (i32.shl (local.get $i) (i32.const 2))
        (local.tee $c (i32.or (i32.shl (local.get $i) (i32.const 16)) (i32.const LITERAL))))
      (if (i32.lt_u (local.get $i) (i32.const 16))
        (then (i32.store offset=CSYM (i32.shl (local.get $i) (i32.const 2)) (local.get $c))))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 256))))
    (loop $next
      (i32.store offset=CRC (i32.shl (local.get $i) (i32.const 2))
        (call $crcbyte (i32.load offset=CRC-1024 (i32.shl (local.get $i) (i32.const 2))) (i32.const 0)))
      (br_if $next (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 2048))))
    ;; code lengths 16: copy the last 3..6 times; 17, 18: 3..10, 11..138 zeros
    (i32.store (i32.const CSYM+64) (i32.const BASE+0x30200))
    (i32.store (i32.const CSYM+68) (i32.const BASE+0x30300))
    (i32.store (i32.const CSYM+72) (i32.const BASE+0xB0700))
    ;; 256 ends the block; 257..284 are lengths from 3; 285 is length 258
    (i32.store (i32.const LSYM+1024) (i32.const END))
    (call $entries (i32.const LSYM+1028) (i32.const 28) (i32.const 3) (i32.const 4))
    (i32.store (i32.const LSYM+1140) (i32.const BASE+0x1020000))
    (i32.store (i32.const LSYM+1144) (i32.const INVALID))
    (i32.store (i32.const LSYM+1148) (i32.const INVALID))
    (call $entries (i32.const DSYM) (i32.const 30) (i32.const 1) (i32.const 2))
    (i32.store (i32.const DSYM+120) (i32.const INVALID))
    (i32.store (i32.const DSYM+124) (i32.const INVALID))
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
    (drop (call $build (i32.const LENS) (i32.const 288) (i32.const FIXED) (i32.const LROOT) (i32.const LSYM)))
    (memory.fill (i32.const LENS) (i32.const 5) (i32.const 32))
    (drop (call $build (i32.const LENS) (i32.const 32) (i32.const FIXED+DIST) (i32.const DROOT) (i32.const DSYM))))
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

  ;; One bounded piece of work: consumes at most $budget input bytes, writes
  ;; at most $budget output bytes (0 stands for 2^28), and returns DONE, NEED,
  ;; MORE or an error. The output is [$wp on entry, $wp on return), and stays
  ;; put until the next call.
  ;;
  ;; What holds throughout, and keeps every access in its region:
  ;;   I1  IN <= $ip <= $iend <= IN_END
  ;;   I2  WB <= $wp <= $stop <= $oend <= WLIMIT outside the fast loop
  ;;   I3  bits of $bb at and above $bc are zero outside the fast loop
  ;;   I4  a match starts at $wp - $dist >= WB: that is checked when the
  ;;       distance is known, and a slide leaves 32 KiB, the largest distance
  ;;   I5  a round of the fast loop starts with $ip <= $iend - 8 and
  ;;       $wp <= $oend - FASTOUT
  (func $step (export "step") (param $budget i32) (result i32)
    (local $bb i64) (local $bc i32) (local $ip i32) (local $iend i32) (local $ip0 i32)
    (local $wp i32) (local $wp0 i32) (local $oend i32) (local $stop i32) (local $limit i32)
    (local $st i32) (local $need i32) (local $drop i32) (local $rc i32) (local $ts i32)
    (local $e i32) (local $n i32) (local $x i32) (local $len i32) (local $d i32) (local $src i32) (local $end i32)
    (local $mask i32) (local $dmask i32) (local $fast i32) (local $dfast i32) (local $cost i32) (local $room i64) (local $v v128)

    (local.set $wp (global.get $wp))
    (if (i32.or (global.get $err) (i32.eq (global.get $st) (i32.const ST_DONE)))
      (then (call $report (local.get $wp)) (return (global.get $err))))
    ;; Slide. The host has taken the last output, and room < SLIDE means that
    ;; more than WHIST bytes are there, so the source lies inside WB.
    (if (i32.gt_u (local.get $wp) (i32.const WLIMIT-SLIDE))
      (then
        (memory.copy (i32.const WB) (i32.sub (local.get $wp) (i32.const WHIST)) (i32.const WHIST))
        (local.set $wp (i32.const WB+WHIST))
        (global.set $ck (local.get $wp))))
    (local.set $wp0 (local.get $wp))
    (local.set $budget (i32.add (call $min (i32.sub (local.get $budget) (i32.const 1)) (i32.const 0xfffffff)) (i32.const 1)))
    (local.set $oend (call $min (i32.add (local.get $wp) (local.get $budget)) (i32.const WLIMIT)))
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
    (local.set $ts (global.get $ts))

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

          (block $done (block $gsize (block $check (block $endblk (block $match (block $dist (block $symbol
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
              (local.set $need (i32.const 0))))
          (local.set $cost (i32.add (local.get $cost) (i32.const BLOCKCOST)))
          (global.set $last (i32.and (local.get $e) (i32.const 1)))
          (local.set $drop (i32.const 3))
          (block $dynamic (block $fixed (block $raw
            (br_table $raw $fixed $dynamic $dynamic (local.tee $x (i32.and (i32.shr_u (local.get $e) (i32.const 1)) (i32.const 3)))))
            ;; stored: skip to the byte boundary, then LEN and NLEN
            (local.set $drop (i32.add (i32.const 3) (i32.and (i32.sub (local.get $bc) (i32.const 3)) (i32.const 7))))
            (local.set $st (i32.const ST_SLEN)) (local.set $need (i32.const 32))
            (br $run))
            (local.set $ts (i32.const FIXED))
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
          (br_if $fail (call $build (i32.const CLENS) (i32.const 19) (i32.const CODES) (i32.const 7) (i32.const CSYM)))
          (global.set $have (i32.const 0))
          (local.set $st (i32.const ST_LENS))
          (br $run))

          ;; ---- $lens: the code lengths themselves, run-length coded ----
          ;; $have < $nall <= 316, and a run that would pass $nall is refused,
          ;; so all writes stay in LENS.
          (loop $next
            ;; the fast table holds this whole code, so no entry is 0
            (local.set $e (i32.load offset=CODES+T_FAST (i32.shl
              (i32.and (i32.wrap_i64 (local.get $bb)) (i32.load (i32.const CODES+T_MASK))) (i32.const 2))))
            (local.set $n (i32.and (local.get $e) (i32.const 255)))
            (local.set $len (i32.add (local.get $n) (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15))))
            (if (i32.lt_u (local.get $bc) (local.get $len))
              (then ;; if not even the code is there, the entry may be a wrong guess: ask for one bit
                (local.set $need (select (i32.add (local.get $bc) (i32.const 1)) (local.get $len) (i32.lt_u (local.get $bc) (local.get $n))))
                (br $run)))
            (local.set $d (i32.add (i32.shr_u (local.get $e) (i32.const 16))
              (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
                       (i32.sub (i32.shl (i32.const 1) (i32.sub (local.get $len) (local.get $n))) (i32.const 1)))))
            (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $len))))
            (local.set $bc (i32.sub (local.get $bc) (local.get $len)))
            (if (i32.and (local.get $e) (i32.const BASE))
              (then ;; $d copies of the last length (2 extra bits) or of zero
                (local.set $rc (i32.const E_REPEAT))
                (br_if $fail (i32.gt_u (i32.add (global.get $have) (local.get $d)) (global.get $nall)))
                (local.set $x (i32.const 0))
                (if (i32.eq (call $extra (local.get $e)) (i32.const 2))
                  (then
                    (br_if $fail (i32.eqz (global.get $have)))
                    (local.set $x (i32.load8_u offset=LENS-1 (global.get $have)))))
                (memory.fill (i32.add (i32.const LENS) (global.get $have)) (local.get $x) (local.get $d))
                (global.set $have (i32.add (global.get $have) (local.get $d))))
              (else
                (i32.store8 offset=LENS (global.get $have) (local.get $d))
                (global.set $have (i32.add (global.get $have) (i32.const 1)))))
            (br_if $next (i32.lt_u (global.get $have) (global.get $nall))))
          (local.set $rc (i32.const E_NOEND))
          (br_if $fail (i32.eqz (i32.load8_u (i32.const LENS+256))))
          (local.set $rc (i32.const E_LENS))
          (br_if $fail (call $build (i32.const LENS) (global.get $nlen) (i32.const DYN) (i32.const LROOT) (i32.const LSYM)))
          (local.set $rc (i32.const E_DISTS))
          (br_if $fail (call $build (i32.add (i32.const LENS) (global.get $nlen)) (i32.sub (global.get $nall) (global.get $nlen))
                                    (i32.const DYN+DIST) (i32.const DROOT) (i32.const DSYM)))
          (local.set $ts (i32.const DYN))
          (local.set $st (i32.const ST_SYMBOL))
          (br $run))

          ;; ---- $symbol: a literal, a length, or the end of the block ----
          (if (i32.and (i32.le_u (i32.add (local.get $ip) (i32.const 8)) (local.get $iend))
                       (i32.le_u (i32.add (local.get $wp) (i32.const FASTOUT)) (local.get $oend)))
           (then
            ;; ==== the fast loop ====
            ;; Each round fills $bb to at least 56 bits with one 8-byte load,
            ;; then decodes literals while 48 bits remain, and at most one
            ;; match: length code 15 + 5 extra, distance code 15 + 13 extra.
            ;; $limit is not looked at until the loop ends.
            (local.set $mask (i32.load offset=T_MASK (local.get $ts)))
            (local.set $dmask (i32.load offset=DIST+T_MASK (local.get $ts)))
            (local.set $fast (i32.add (local.get $ts) (i32.const T_FAST)))
            (local.set $dfast (i32.add (local.get $ts) (i32.const DIST+T_FAST)))
            (local.set $rc (i32.const 0))
            (block $leave
             (loop $round
              (br_if $leave (i32.gt_u (i32.add (local.get $ip) (i32.const 8)) (local.get $iend)))
              (br_if $leave (i32.gt_u (i32.add (local.get $wp) (i32.const FASTOUT)) (local.get $oend)))
              ;; $bc becomes 56..63. Bits above it are left in $bb: they are
              ;; the same input the next load brings again.
              (local.set $bb (i64.or (local.get $bb) (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
              (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.sub (i32.const 63) (local.get $bc)) (i32.const 3))))
              (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
              (local.set $e (i32.load (i32.add (local.get $fast)
                (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)) (i32.const 2)))))
              (loop $code
                (local.set $n (i32.and (local.get $e) (i32.const 255)))
                (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
                (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
                (if (i32.and (local.get $e) (i32.const LITERAL))
                  (then
                    (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 16)))
                    (local.set $wp (i32.add (local.get $wp) (i32.const 1)))
                    (br_if $round (i32.lt_u (local.get $bc) (i32.const 48)))
                    (local.set $e (i32.load (i32.add (local.get $fast)
                      (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $mask)) (i32.const 2)))))
                    (br $code)))
                (if (i32.eqz (local.get $e))
                  (then
                    (local.set $e (call $slow (local.get $ts) (i32.const LSYM) (i32.wrap_i64 (local.get $bb)) (i32.const 15)))
                    (br $code))))
              (if (i32.and (local.get $e) (i32.const BASE))
                (then
                  (local.set $x (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15)))
                  (local.set $len (i32.add (i32.shr_u (local.get $e) (i32.const 16))
                    (i32.and (i32.wrap_i64 (local.get $bb)) (i32.sub (i32.shl (i32.const 1) (local.get $x)) (i32.const 1)))))
                  (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $x))))
                  (local.set $bc (i32.sub (local.get $bc) (local.get $x)))
                  (local.set $e (i32.load (i32.add (local.get $dfast)
                    (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $dmask)) (i32.const 2)))))
                  (if (i32.eqz (local.get $e))
                    (then (local.set $e (call $slow (i32.add (local.get $ts) (i32.const DIST)) (i32.const DSYM) (i32.wrap_i64 (local.get $bb)) (i32.const 15)))))
                  (local.set $rc (i32.const E_DCODE))
                  (br_if $leave (i32.and (local.get $e) (i32.const INVALID)))
                  (local.set $n (i32.and (local.get $e) (i32.const 255)))
                  (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
                  (local.set $x (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15)))
                  (local.set $d (i32.add (i32.shr_u (local.get $e) (i32.const 16))
                    (i32.and (i32.wrap_i64 (local.get $bb)) (i32.sub (i32.shl (i32.const 1) (local.get $x)) (i32.const 1)))))
                  (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $x))))
                  (local.set $bc (i32.sub (local.get $bc) (i32.add (local.get $n) (local.get $x))))
                  (local.set $rc (i32.const E_FAR))
                  (br_if $leave (i32.gt_u (local.get $d) (i32.sub (local.get $wp) (i32.const WB))))   ;; I4
                  (local.set $rc (i32.const 0))
                  (local.set $src (i32.sub (local.get $wp) (local.get $d)))
                  (local.set $end (i32.add (local.get $wp) (local.get $len)))
                  ;; Copy 16 bytes at a time. The last store may run up to 15
                  ;; bytes past $end; FASTOUT leaves room for that.
                  (if (i32.ge_u (local.get $d) (i32.const 16))
                    (then
                      (loop $chunk
                        (v128.store align=1 (local.get $wp) (v128.load align=1 (local.get $src)))
                        (local.set $src (i32.add (local.get $src) (i32.const 16)))
                        (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 16))) (local.get $end)))))
                    (else
                      ;; The match overlaps its own output, so it repeats its
                      ;; first $d bytes. Spread them over 16 bytes with PERM
                      ;; and advance by a multiple of $d, to stay in phase.
                      (local.set $v (i8x16.swizzle (v128.load align=1 (local.get $src))
                                                   (v128.load offset=PERM (i32.shl (local.get $d) (i32.const 4)))))
                      (local.set $x (i32.load8_u offset=STEP (local.get $d)))
                      (loop $chunk
                        (v128.store align=1 (local.get $wp) (local.get $v))
                        (br_if $chunk (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (local.get $x))) (local.get $end))))))
                  (local.set $wp (local.get $end))
                  (br $round)))
              (if (i32.and (local.get $e) (i32.const END))
                (then (local.set $st (i32.const ST_ENDBLK)))
                (else (local.set $rc (i32.const E_LCODE))))))
            (local.set $bb (call $low (local.get $bb) (local.get $bc)))   ;; I3
            (if (i32.gt_u (local.get $wp) (local.get $limit))
              (then (local.set $wp (local.get $limit)) (local.set $rc (i32.const E_LIMIT))))
            (br_if $fail (local.get $rc))
            ;; stopped by one of the two guards: this state runs again, and
            ;; now takes the careful path
            (br $run)))

          ;; careful path: one symbol, using only bits that are really there
          (local.set $e (call $decode (local.get $ts) (i32.const LSYM) (local.get $e) (local.get $bc)))
          (if (i32.eqz (local.get $e)) (then (local.set $need (i32.add (local.get $bc) (i32.const 1))) (br $run)))
          (local.set $rc (i32.const E_LCODE))
          (br_if $fail (i32.and (local.get $e) (i32.const INVALID)))
          (local.set $n (i32.add (i32.and (local.get $e) (i32.const 255)) (call $extra (local.get $e))))
          (if (i32.gt_u (local.get $n) (local.get $bc)) (then (local.set $need (local.get $n)) (br $run)))
          (if (i32.and (local.get $e) (i32.const LITERAL))
            (then
              (br_if $full (i32.eq (local.get $wp) (local.get $stop)))
              (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 16)))
              (local.set $wp (i32.add (local.get $wp) (i32.const 1))))
            (else
              (global.set $left (call $value (local.get $e) (local.get $bb)))
              (local.set $st (select (i32.const ST_ENDBLK) (i32.const ST_DIST) (i32.and (local.get $e) (i32.const END))))))
          (local.set $drop (local.get $n))
          (br $run))

          ;; ---- $dist: the distance that follows a length ----
          (local.set $e (call $decode (i32.add (local.get $ts) (i32.const DIST)) (i32.const DSYM) (local.get $e) (local.get $bc)))
          (if (i32.eqz (local.get $e)) (then (local.set $need (i32.add (local.get $bc) (i32.const 1))) (br $run)))
          (local.set $rc (i32.const E_DCODE))
          (br_if $fail (i32.and (local.get $e) (i32.const INVALID)))
          (local.set $n (i32.add (i32.and (local.get $e) (i32.const 255)) (call $extra (local.get $e))))
          (if (i32.gt_u (local.get $n) (local.get $bc)) (then (local.set $need (local.get $n)) (br $run)))
          (global.set $dist (call $value (local.get $e) (local.get $bb)))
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
    (global.set $ts (local.get $ts))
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
