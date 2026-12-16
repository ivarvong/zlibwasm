;; =====================================================================
;; wat-inflate -- a hand-written WebAssembly inflater.
;;   formats : zlib (RFC 1950), raw deflate (RFC 1951), gzip (RFC 1952)
;;   extras  : Adler-32, CRC-32, exact consumed-input reporting, output
;;             limit / exact-size enforcement, bounded "step" execution
;;
;; This file is the first of several src/*.wat parts that build.mjs
;; concatenates in name order.  The only preprocessing is textual:
;;   * ";;@const NAME expr" defines a named constant (JS integer expr, may
;;     use earlier names); NAME between percent signs is replaced by its
;;     value, and sums of such names inside a const operand are folded.
;;   * lines starting with ";;@I " are un-commented in the instrumented
;;     build only (statistics counters); ";;@S " in the SIMD build only;
;;     ";;@N " in the scalar build only.
;; No compiler is involved; the expanded text is written to build/*.wat.
;;
;; ---------------------------------------------------------------------
;; MEMORY LAYOUT (one linear memory, min = max = 3 pages = 196,608 bytes,
;; never grown).  Every region: [offset, offset+size).
;; ---------------------------------------------------------------------
;;@const PAGES      3
;;@const MEM        PAGES*65536
;; 0x00000 .. 0x00040   null guard (never addressed)
;;@const RES        0x40
;;@const RES_SIZE   64
;; RES: result block, 12 x u32 written at the end of every state-changing
;; export so the host needs no getter calls:
;;   +0 in_pos   +4 in_end   +8 out_ptr  +12 out_len
;;   +16 total_in lo  +20 hi  +24 total_out lo  +28 hi
;;   +32 crc_in  +36 check (Adler-32 / CRC-32 of the output)
;;   +40 status of the last step  +44 reserved
;; 0x00080 .. 0x000A0   unused
;;@const OFFS       0xA0
;; OFFS: 16 x u16 scratch for canonical-code construction
;;@const ORDER      0xC0
;; ORDER: 19 bytes, code-length-code permutation (data segment)
;;@const LSYMTAB    0x100
;; LSYMTAB: 288 x u32  literal/length symbol -> entry (without code len)
;;@const DSYMTAB    0x580
;; DSYMTAB: 32 x u32   distance symbol -> entry
;;@const LENS       0x600
;;@const LENS_SIZE  320
;; LENS: code lengths of the dynamic block being read (<= 316 used)
;;@const CLENS      0x740
;; CLENS: 19 code-length-code lengths (32 reserved)
;;@const PCLENS     0x760
;; PCLENS: copy of CLENS for which CLFAST is currently built (32 reserved)
;; 0x00780 .. 0x00800   unused
;;@const CRCTAB     0x800
;;@const CRCTAB_SIZE 8192
;; CRCTAB: 8 x 256 x u32 slice-by-8 CRC-32 tables (built at start)
;;@const FIXED      0x2800
;;@const DYN        0x5400
;; FIXED / DYN: two "table sets", layout below (TSET bytes each)
;;@const T_LCNT     0
;;@const T_LSYM     32
;;@const T_DCNT     608
;;@const T_DSYM     640
;;@const T_LMASK    704
;;@const T_DMASK    708
;;@const T_LFAST    0x400
;;@const T_DFAST    0x2400
;;@const TSET       0x2C00
;;   T_LCNT 16 x u16 count of lit/len codes per length
;;   T_LSYM 288 x u16 lit/len symbols sorted by (length, symbol)
;;   T_DCNT 16 x u16, T_DSYM 32 x u16: same for distance codes
;;   T_LMASK, T_DMASK u32: index masks of the two fast tables
;;   T_LFAST (1<<LROOT) x u32 fast table (8192 bytes reserved, LROOT<=11)
;;   T_DFAST (1<<DROOT) x u32 fast table (2048 bytes reserved, DROOT<=9)
;;@const LROOT      10
;;@const LMASK      (1<<LROOT)-1
;;@const DROOT      8
;;@const DMASK      (1<<DROOT)-1
;;@const CLFAST     0x8000
;; CLFAST: 128 x u32 fast table of the code-length code (max 7 bits)
;;@const CLCNT      0x8200
;;@const CLSYM      0x8220
;;@const CLSYMTAB   0x8260
;;@const CLMASK     0x82C0
;; CLCNT 16 x u16, CLSYM 19 x u16 (64 reserved), CLSYMTAB 19 x u32,
;; CLMASK u32 index mask of CLFAST
;;@const PERM       0x8300
;;@const STEP       0x8400
;; PERM: 16 x 16 bytes, PERM[d][i] = i mod d  (SIMD short-distance copy)
;; STEP: 16 bytes, STEP[d] = 16 - (16 mod d)  (largest multiple of d <= 16)
;; 0x08410 .. 0x08800   unused
;;@const IN         0x8800
;;@const IN_SIZE    0xF800
;;@const IN_END     IN+IN_SIZE
;; IN: input region (63,488 bytes); the host writes compressed bytes here
;;@const WB         IN_END
;;@const WHIST      32768
;;@const OUTCAP     65536
;;@const WLIMIT     WB+WHIST+OUTCAP
;; WB: inflate window + output (98,304 bytes).  Linear, not circular:
;; bytes are decoded at wp, WB <= wp <= WLIMIT; when fewer than SLIDE_MIN
;; bytes of room remain the last WHIST bytes are moved down to WB (a
;; "slide").  WLIMIT == end of memory.
;;@const SLIDE_MIN  1024
;;@const FAST_OUT   296
;;@const FAST_IN    8
;;@const CHAIN_MIN  48
;;@const REUSE_CL   1
;;@const LAZY_DIST  1
;;@const VDOUBLE    1
;; optimisation switches (1 = on; overridden to 0 only by bench/ablation.mjs):
;;   REUSE_CL  keep CLFAST when a block's code-length-code lengths equal the previous block's
;;   LAZY_DIST build a dynamic block's distance table at its first distance code
;;   VDOUBLE   (SIMD build) v128 loops instead of memory.copy/fill in table construction
;; The fast loop runs only with >= FAST_IN unread input bytes and >=
;; FAST_OUT bytes of output room: one iteration writes at most 16 chained
;; literals + one 258-byte match + < 16 bytes of chunk-copy overshoot = 289
;; bytes, so every store ends below oend <= WLIMIT.  No slack bytes beyond
;; WLIMIT are needed.  CHAIN_MIN: literals are chained without a refill
;; while >= 48 bits remain (64 disables chaining; ablation only).
;; ---------------------------------------------------------------------
;; entry format of the fast tables and symbol tables (u32):
;;   bits 0..7   code length in bits (0 only in symtab / "slow" marker)
;;   bits 8..11  number of extra bits
;;   bit  12     0x1000 literal        (value = byte)
;;   bit  13     0x2000 length / dist  (value = base)
;;   bit  14     0x4000 end of block
;;   bit  15     0x8000 invalid code
;;   bits 16..31 value
;;   whole entry 0  => code longer than the root: use canonical slow path
;;@const F_LIT  0x1000
;;@const F_BASE 0x2000
;;@const F_EOB  0x4000
;;@const F_BAD  0x8000
;; ---------------------------------------------------------------------
;; status codes returned by inf_step / inf_start
;;@const S_DONE   0
;;@const S_INPUT  1
;;@const S_AGAIN  2
;; errors (negative, sticky until the next inf_init)
;;@const E_ZHDR    -1
;;@const E_FDICT   -2
;;@const E_BTYPE   -3
;;@const E_STORED  -4
;;@const E_COUNTS  -5
;;@const E_CLSET   -6
;;@const E_REPEAT  -7
;;@const E_NOEOB   -8
;;@const E_LSET    -9
;;@const E_DSET    -10
;;@const E_LCODE   -11
;;@const E_DCODE   -12
;;@const E_FAR     -13
;;@const E_CHECK   -14
;;@const E_LONG    -15
;;@const E_SHORT   -16
;;@const E_GZHDR   -17
;;@const E_GZHCRC  -18
;;@const E_GZLEN   -19
;;@const E_USAGE   -60
;; formats
;;@const FMT_ZLIB 0
;;@const FMT_RAW  1
;;@const FMT_GZIP 2
;; inflate states
;;@const ST_ZHEAD 0
;;@const ST_BLK 1
;;@const ST_SLEN 2
;;@const ST_COPY 3
;;@const ST_DYNHDR 4
;;@const ST_CLENS 5
;;@const ST_DYNLENS 6
;;@const ST_LEN 7
;;@const ST_LENEXT 8
;;@const ST_DIST 9
;;@const ST_DISTEXT 10
;;@const ST_MATCH 11
;;@const ST_BLKEND 12
;;@const ST_CHECK 13
;;@const ST_DONE 14
;;@const ST_GZ0 15
;;@const ST_GZ1 16
;;@const ST_GZNEXT 17
;;@const ST_GZXLEN 18
;;@const ST_GZEXTRA 19
;;@const ST_GZSTR 20
;;@const ST_GZHCRC 21
;;@const ST_GZLEN 22
;; =====================================================================
(module $inflate
  (memory (export "memory") %PAGES% %PAGES%)

  ;; layout constants exported so the host never hard-codes an address
  (global (export "IN")        i32 (i32.const %IN%))
  (global (export "IN_SIZE")   i32 (i32.const %IN_SIZE%))
  (global (export "WB")        i32 (i32.const %WB%))
  (global (export "WLIMIT")    i32 (i32.const %WLIMIT%))
  (global (export "OUTCAP")    i32 (i32.const %OUTCAP%))
  (global (export "RES")       i32 (i32.const %RES%))
  (global (export "MEM_SIZE")  i32 (i32.const %MEM%))
  (global (export "LROOT")     i32 (i32.const %LROOT%))
  (global (export "DROOT")     i32 (i32.const %DROOT%))

  (data (i32.const %ORDER%) "\10\11\12\00\08\07\09\06\0a\05\0b\04\0c\03\0d\02\0e\01\0f")

  ;; ---------------- input cursor (IN region) --------------------------
  ;; invariant: IN <= $ip <= $iend <= IN_END
  (global $ip   (mut i32) (i32.const %IN%))
  (global $iend (mut i32) (i32.const %IN%))
  (global $uerr (mut i32) (i32.const 0))   ;; API misuse flag (non-sticky info)

;;@I   ;; ---------------- instrumentation counters ----------------------
;;@I   (global $c_in      (mut i64) (i64.const 0))  ;; 0 inflate bytes in
;;@I   (global $c_out     (mut i64) (i64.const 0))  ;; 1 inflate bytes out
;;@I   (global $c_stored  (mut i64) (i64.const 0))  ;; 2 stored blocks
;;@I   (global $c_fixed   (mut i64) (i64.const 0))  ;; 3 fixed blocks
;;@I   (global $c_dyn     (mut i64) (i64.const 0))  ;; 4 dynamic blocks
;;@I   (global $c_build   (mut i64) (i64.const 0))  ;; 5 table builds
;;@I   (global $c_fastsym (mut i64) (i64.const 0))  ;; 6 fast-loop symbols
;;@I   (global $c_fastmiss (mut i64) (i64.const 0)) ;; 7 fast-loop root-table misses
;;@I   (global $c_slowsym (mut i64) (i64.const 0))  ;; 8 careful-path symbols
;;@I   (global $c_slowmiss (mut i64) (i64.const 0)) ;; 9 careful-path root-table misses
;;@I   (global $c_steps   (mut i64) (i64.const 0))  ;; 10 inflate step calls
;;@I   (global $c_maxwork (mut i64) (i64.const 0))  ;; 11 max (in+out) of one call
;;@I   (global $c_hw_wb   (mut i64) (i64.const 0))  ;; 12 high-water of wp-WB
;;@I   (global $c_hw_in   (mut i64) (i64.const 0))  ;; 13 high-water of iend-IN
;;@I   (global $c_slides  (mut i64) (i64.const 0))  ;; 14 window slides
;;@I   (global $c_clreuse (mut i64) (i64.const 0))  ;; 15 code-length tables reused
;;@I   (global $c_distbuilt (mut i64) (i64.const 0)) ;; 16 deferred distance tables actually built
;;@I   (func (export "stat") (param $i i32) (result f64)
;;@I     (local $v i64)
;;@I     (block $d (block $b16 (block $b15 (block $b14 (block $b13 (block $b12 (block $b11 (block $b10
;;@I      (block $b9 (block $b8 (block $b7 (block $b6 (block $b5 (block $b4 (block $b3 (block $b2 (block $b1 (block $b0
;;@I       (br_table $b0 $b1 $b2 $b3 $b4 $b5 $b6 $b7 $b8 $b9 $b10 $b11 $b12 $b13 $b14 $b15 $b16 $d (local.get $i)))
;;@I       (local.set $v (global.get $c_in)) (br $d))
;;@I       (local.set $v (global.get $c_out)) (br $d))
;;@I       (local.set $v (global.get $c_stored)) (br $d))
;;@I       (local.set $v (global.get $c_fixed)) (br $d))
;;@I       (local.set $v (global.get $c_dyn)) (br $d))
;;@I       (local.set $v (global.get $c_build)) (br $d))
;;@I       (local.set $v (global.get $c_fastsym)) (br $d))
;;@I       (local.set $v (global.get $c_fastmiss)) (br $d))
;;@I       (local.set $v (global.get $c_slowsym)) (br $d))
;;@I       (local.set $v (global.get $c_slowmiss)) (br $d))
;;@I       (local.set $v (global.get $c_steps)) (br $d))
;;@I       (local.set $v (global.get $c_maxwork)) (br $d))
;;@I       (local.set $v (global.get $c_hw_wb)) (br $d))
;;@I       (local.set $v (global.get $c_hw_in)) (br $d))
;;@I       (local.set $v (global.get $c_slides)) (br $d))
;;@I       (local.set $v (global.get $c_clreuse)) (br $d))
;;@I       (local.set $v (global.get $c_distbuilt)))
;;@I     (f64.convert_i64_u (local.get $v)))
;;@I   (func (export "stat_reset")
;;@I     (global.set $c_in (i64.const 0)) (global.set $c_out (i64.const 0)) (global.set $c_stored (i64.const 0))
;;@I     (global.set $c_fixed (i64.const 0)) (global.set $c_dyn (i64.const 0)) (global.set $c_build (i64.const 0))
;;@I     (global.set $c_fastsym (i64.const 0)) (global.set $c_fastmiss (i64.const 0)) (global.set $c_slowsym (i64.const 0))
;;@I     (global.set $c_slowmiss (i64.const 0)) (global.set $c_steps (i64.const 0)) (global.set $c_maxwork (i64.const 0))
;;@I     (global.set $c_hw_wb (i64.const 0)) (global.set $c_hw_in (i64.const 0)) (global.set $c_slides (i64.const 0))
;;@I     (global.set $c_clreuse (i64.const 0)) (global.set $c_distbuilt (i64.const 0)))

  ;; =====================================================================
  ;; input region API
  ;; =====================================================================
  ;; in_begin: move any unread bytes to the start of IN and return the
  ;; free capacity.  The host then writes at in_wptr() and calls in_commit.
  ;; Bounds: n = iend-ip <= IN_SIZE by the cursor invariant.
  (func (export "in_begin") (result i32)
    (local $n i32)
    (local.set $n (i32.sub (global.get $iend) (global.get $ip)))
    (if (i32.and (i32.ne (local.get $n) (i32.const 0)) (i32.ne (global.get $ip) (i32.const %IN%)))
      (then (memory.copy (i32.const %IN%) (global.get $ip) (local.get $n))))
    (global.set $ip (i32.const %IN%))
    (global.set $iend (i32.add (i32.const %IN%) (local.get $n)))
    (call $res_in)
    (i32.sub (i32.const %IN_SIZE%) (local.get $n)))
  (func (export "in_wptr") (result i32) (global.get $iend))
  (func (export "in_rptr") (result i32) (global.get $ip))
  (func (export "in_avail") (result i32) (i32.sub (global.get $iend) (global.get $ip)))
  ;; in_commit(n): n more bytes are valid at in_wptr().  Rejects n beyond
  ;; the region (returns E_USAGE and changes nothing).
  (func (export "in_commit") (param $n i32) (result i32)
    (if (i32.gt_u (local.get $n) (i32.sub (i32.const %IN_END%) (global.get $iend)))
      (then (global.set $uerr (i32.const 1)) (return (i32.const %E_USAGE%))))
    (global.set $iend (i32.add (global.get $iend) (local.get $n)))
;;@I     (if (i64.gt_u (i64.extend_i32_u (i32.sub (global.get $iend) (i32.const %IN%))) (global.get $c_hw_in))
;;@I       (then (global.set $c_hw_in (i64.extend_i32_u (i32.sub (global.get $iend) (i32.const %IN%))))))
    (call $res_in)
    (i32.const 0))
  ;; in_reset: drop all buffered input
  (func $in_reset (export "in_reset")
    (global.set $ip (i32.const %IN%)) (global.set $iend (i32.const %IN%))
    (call $res_in))
  ;; in_skip(n): consume n buffered input bytes without inflating them.
  ;; Rejected beyond iend.
  (func (export "in_skip") (param $n i32) (result i32)
    (if (i32.gt_u (local.get $n) (i32.sub (global.get $iend) (global.get $ip)))
      (then (global.set $uerr (i32.const 1)) (return (i32.const %E_USAGE%))))
    (global.set $ip (i32.add (global.get $ip) (local.get $n)))
    (call $res_in)
    (i32.const 0))
  (func (export "usage_error") (result i32)
    (local $v i32) (local.set $v (global.get $uerr)) (global.set $uerr (i32.const 0)) (local.get $v))
  ;; result block: input cursor part
  (func $res_in
    (i32.store (i32.const %RES%) (global.get $ip))
    (i32.store (i32.const %RES%+4) (global.get $iend)))
