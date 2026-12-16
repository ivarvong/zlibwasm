
  ;; =====================================================================
  ;; inflate: RFC 1950 zlib / RFC 1951 raw deflate / RFC 1952 gzip
  ;; =====================================================================
  (global $err    (mut i32) (i32.const 0))   ;; sticky inflate error (0 = none)
  (global $fmt    (mut i32) (i32.const 0))   ;; FMT_ZLIB / FMT_RAW / FMT_GZIP
  (global $exact  (mut i32) (i32.const 0))   ;; 1 = output must be exactly $expect bytes
  (global $gzf    (mut i32) (i32.const 0))   ;; gzip FLG bits not yet processed
  (global $hcrc   (mut i32) (i32.const -1))  ;; gzip header CRC-32, pre-inversion form
  (global $crcin  (mut i32) (i32.const 0))   ;; 1 = keep CRC-32 of the consumed input
  (global $icrc   (mut i32) (i32.const 0))   ;; that CRC (seedable with inf_set_crc)
  (global $discard (mut i32) (i32.const 0))  ;; 1 = report no output (boundary finding)
  (global $st     (mut i32) (i32.const %ST_DONE%))
  (global $need   (mut i32) (i32.const 0))   ;; bits the current state needs before it can act
  (global $bb     (mut i64) (i64.const 0))   ;; bit buffer, LSB first; bits >= $bc are zero
  (global $bc     (mut i32) (i32.const 0))   ;; number of valid bits in $bb
  (global $wp     (mut i32) (i32.const %WB%)) ;; write position in WB..WLIMIT
  (global $ck     (mut i32) (i32.const %WB%)) ;; output before $ck is in adler/total
  (global $optr   (mut i32) (i32.const %WB%)) ;; output of the last step: [optr, optr+olen)
  (global $olen   (mut i32) (i32.const 0))
  (global $adler  (mut i32) (i32.const 1))   ;; output check: Adler-32 (zlib) or CRC-32 (gzip)
  (global $tout   (mut i64) (i64.const 0))   ;; total output bytes of this stream
  (global $tin    (mut i64) (i64.const 0))   ;; total input bytes consumed by this stream
  (global $expect (mut i64) (i64.const -1))  ;; output limit (exact size if $exact), -1 = none
  (global $last   (mut i32) (i32.const 0))   ;; BFINAL of the current block
  (global $blen   (mut i32) (i32.const 0))   ;; stored bytes left / match length left
  (global $dist   (mut i32) (i32.const 0))
  (global $extra  (mut i32) (i32.const 0))
  (global $nlen   (mut i32) (i32.const 0))
  (global $ndist  (mut i32) (i32.const 0))
  (global $ncode  (mut i32) (i32.const 0))
  (global $have   (mut i32) (i32.const 0))
  (global $ts     (mut i32) (i32.const %FIXED%)) ;; current table set: FIXED or DYN only
  (global $clok   (mut i32) (i32.const 0))   ;; 1 = CLFAST is the table for the lengths in PCLENS
  (global $dlazy  (mut i32) (i32.const 0))   ;; 1 = the DYN distance table is validated but not built yet

  ;; ---- static tables (built once by the start function) ---------------
  (func $tab_init
    (local $i i32) (local $x i32) (local $b i32)
    ;; literals 0..255
    (loop $l
      (i32.store (i32.add (i32.const %LSYMTAB%) (i32.shl (local.get $i) (i32.const 2)))
                 (i32.or (i32.shl (local.get $i) (i32.const 16)) (i32.const %F_LIT%)))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 256))))
    (i32.store (i32.const %LSYMTAB%+1024) (i32.const %F_EOB%))
    ;; length symbols 257..284: extra = i<8 ? 0 : (i-4)>>2, bases 3,4,...
    (local.set $i (i32.const 0)) (local.set $b (i32.const 3))
    (loop $l
      (local.set $x (select (i32.const 0) (i32.shr_u (i32.sub (local.get $i) (i32.const 4)) (i32.const 2)) (i32.lt_u (local.get $i) (i32.const 8))))
      (i32.store (i32.add (i32.const %LSYMTAB%+1028) (i32.shl (local.get $i) (i32.const 2)))
                 (i32.or (i32.or (i32.shl (local.get $b) (i32.const 16)) (i32.shl (local.get $x) (i32.const 8))) (i32.const %F_BASE%)))
      (local.set $b (i32.add (local.get $b) (i32.shl (i32.const 1) (local.get $x))))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 28))))
    (i32.store (i32.const %LSYMTAB%+1140) (i32.const 0x01022000))  ;; 285: length 258, 0 extra
    (i32.store (i32.const %LSYMTAB%+1144) (i32.const %F_BAD%))     ;; 286
    (i32.store (i32.const %LSYMTAB%+1148) (i32.const %F_BAD%))     ;; 287
    ;; distance symbols 0..29: extra = i<4 ? 0 : (i-2)>>1, bases 1,2,...
    (local.set $i (i32.const 0)) (local.set $b (i32.const 1))
    (loop $l
      (local.set $x (select (i32.const 0) (i32.shr_u (i32.sub (local.get $i) (i32.const 2)) (i32.const 1)) (i32.lt_u (local.get $i) (i32.const 4))))
      (i32.store (i32.add (i32.const %DSYMTAB%) (i32.shl (local.get $i) (i32.const 2)))
                 (i32.or (i32.or (i32.shl (local.get $b) (i32.const 16)) (i32.shl (local.get $x) (i32.const 8))) (i32.const %F_BASE%)))
      (local.set $b (i32.add (local.get $b) (i32.shl (i32.const 1) (local.get $x))))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 30))))
    (i32.store (i32.const %DSYMTAB%+120) (i32.const %F_BAD%))
    (i32.store (i32.const %DSYMTAB%+124) (i32.const %F_BAD%))
    ;; code-length symbols 0..18
    (local.set $i (i32.const 0))
    (loop $l
      (i32.store (i32.add (i32.const %CLSYMTAB%) (i32.shl (local.get $i) (i32.const 2)))
                 (i32.or (i32.shl (local.get $i) (i32.const 16)) (i32.const %F_LIT%)))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 19))))
    ;; SIMD short-distance copy tables (unused by the scalar build)
    (local.set $x (i32.const 1))
    (loop $ld
      (local.set $i (i32.const 0))
      (loop $li
        (i32.store8 (i32.add (i32.add (i32.const %PERM%) (i32.shl (local.get $x) (i32.const 4))) (local.get $i))
                    (i32.rem_u (local.get $i) (local.get $x)))
        (br_if $li (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 16))))
      (i32.store8 (i32.add (i32.const %STEP%) (local.get $x)) (i32.sub (i32.const 16) (i32.rem_u (i32.const 16) (local.get $x))))
      (br_if $ld (i32.lt_u (local.tee $x (i32.add (local.get $x) (i32.const 1))) (i32.const 16))))
    ;; fixed Huffman code (RFC 1951 3.2.6)
    (memory.fill (i32.const %LENS%) (i32.const 8) (i32.const 144))
    (memory.fill (i32.const %LENS%+144) (i32.const 9) (i32.const 112))
    (memory.fill (i32.const %LENS%+256) (i32.const 7) (i32.const 24))
    (memory.fill (i32.const %LENS%+280) (i32.const 8) (i32.const 8))
    (drop (call $build (i32.const %LENS%) (i32.const 288) (i32.const %FIXED%+%T_LCNT%) (i32.const %FIXED%+%T_LSYM%)
                       (i32.const %FIXED%+%T_LFAST%) (i32.const %LROOT%) (i32.const %LSYMTAB%) (i32.const %FIXED%+%T_LMASK%) (i32.const 0)))
    (memory.fill (i32.const %LENS%) (i32.const 5) (i32.const 32))
    (drop (call $build (i32.const %LENS%) (i32.const 32) (i32.const %FIXED%+%T_DCNT%) (i32.const %FIXED%+%T_DSYM%)
                       (i32.const %FIXED%+%T_DFAST%) (i32.const %DROOT%) (i32.const %DSYMTAB%) (i32.const %FIXED%+%T_DMASK%) (i32.const 0))))

  ;; ---- canonical Huffman table construction ---------------------------
  ;; lens[0..n) are code lengths 0..15 (masked with 15 here, so the count
  ;; index is always < 16).  Returns
  ;;   0 complete code            1 over-subscribed (reject)
  ;;   2 incomplete, not allowed  3 incomplete but zlib-compatible:
  ;;     no codes at all, or exactly one code and it has length 1.
  ;; Check (Kraft): left starts at 1, per length left = 2*left - count;
  ;; left < 0 <=> over-subscribed; final left > 0 <=> incomplete.
  ;;
  ;; Fast table: r = min(root, longest code length), at least 1; the table
  ;; has 2^r entries and its index mask 2^r-1 is stored at maskp.  It is
  ;; built by doubling: after length len is processed, entries [0, 2^len)
  ;; are final for all codes of length <= len (an entry is indexed by the
  ;; bit-reversed code; shorter codes repeat with period 2^their length, so
  ;; copying the lower half onto the upper half extends every shorter code
  ;; correctly, and untouched slots stay 0 = "longer code, slow path", or
  ;; stay "invalid" for an allowed incomplete code).  Each code of length
  ;; len then needs exactly one store, at its reversed code `huff`, which
  ;; is advanced with zlib's backwards increment.
  ;; Bounds: cnt[0..16) u16; sym[0..nsym) u16 with nsym <= n <= 288 (the
  ;; OFFS cursors partition [0,nsym)); huff < 2^len <= 2^r <= 2^root for
  ;; every code of a non-over-subscribed set, and the doubling writes
  ;; [2^(len-1), 2^len) entries, so all fast-table stores are below 2^root.
  (func $build (param $lens i32) (param $n i32) (param $cnt i32) (param $sym i32)
               (param $fast i32) (param $root i32) (param $symtab i32) (param $maskp i32) (param $defer i32) (result i32)
    (local $i i32) (local $len i32) (local $left i32) (local $p i32) (local $c i32) (local $huff i32)
    (local $idx i32) (local $k i32) (local $incr i32) (local $cur i32) (local $nsym i32) (local $t i32) (local $max i32)
;;@I     (global.set $c_build (i64.add (global.get $c_build) (i64.const 1)))
;;@N     (memory.fill (local.get $cnt) (i32.const 0) (i32.const 32))
;;@S     (if (i32.const %VDOUBLE%)
;;@S       (then (v128.store align=1 (local.get $cnt) (v128.const i32x4 0 0 0 0))
;;@S             (v128.store align=1 (i32.add (local.get $cnt) (i32.const 16)) (v128.const i32x4 0 0 0 0)))
;;@S       (else (memory.fill (local.get $cnt) (i32.const 0) (i32.const 32))))
    ;; (eight zero lengths at a time are skipped; the 8-byte load is made
    ;; only when i+8 <= n, so it stays inside lens[0..n).  Zero lengths are
    ;; not counted here: nsym is counted directly.)
    (block $b (loop $l
      (br_if $b (i32.ge_u (local.get $i) (local.get $n)))
      (if (i32.le_u (i32.add (local.get $i) (i32.const 8)) (local.get $n))
        (then (if (i64.eqz (i64.load align=1 (i32.add (local.get $lens) (local.get $i))))
          (then (local.set $i (i32.add (local.get $i) (i32.const 8))) (br $l)))))
      (local.set $p (i32.add (local.get $cnt)
        (i32.shl (i32.and (i32.load8_u (i32.add (local.get $lens) (local.get $i))) (i32.const 15)) (i32.const 1))))
      (i32.store16 (local.get $p) (i32.add (i32.load16_u (local.get $p)) (i32.const 1)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (i32.store16 (local.get $cnt) (i32.const 0))
    (local.set $left (i32.const 1))
    (local.set $len (i32.const 1))
    (loop $l
      (local.set $c (i32.load16_u (i32.add (local.get $cnt) (i32.shl (local.get $len) (i32.const 1)))))
      (local.set $nsym (i32.add (local.get $nsym) (local.get $c)))
      (if (local.get $c) (then (local.set $max (local.get $len))))
      (local.set $left (i32.sub (i32.shl (local.get $left) (i32.const 1)) (local.get $c)))
      (if (i32.lt_s (local.get $left) (i32.const 0)) (then (return (i32.const 1))))
      (br_if $l (i32.le_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (i32.const 15))))
    (if (i32.and (i32.gt_s (local.get $left) (i32.const 0))
                 (i32.ne (i32.load16_u (i32.add (local.get $cnt) (i32.const 2))) (local.get $nsym)))
      (then (return (i32.const 2))))
    ;; $defer: validation only (the caller builds the table later, if it is ever needed)
    (if (local.get $defer)
      (then (return (select (i32.const 3) (i32.const 0) (i32.gt_s (local.get $left) (i32.const 0))))))
    ;; offsets of each length in the sorted symbol array
    (i32.store16 (i32.const %OFFS%+2) (i32.const 0))
    (local.set $len (i32.const 1))
    (loop $l
      (i32.store16 (i32.add (i32.const %OFFS%+2) (i32.shl (local.get $len) (i32.const 1)))
        (i32.add (i32.load16_u (i32.add (i32.const %OFFS%) (i32.shl (local.get $len) (i32.const 1))))
                 (i32.load16_u (i32.add (local.get $cnt) (i32.shl (local.get $len) (i32.const 1))))))
      (br_if $l (i32.lt_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (i32.const 15))))
    (local.set $i (i32.const 0))
    (block $b (loop $l
      (br_if $b (i32.ge_u (local.get $i) (local.get $n)))
      (if (i32.le_u (i32.add (local.get $i) (i32.const 8)) (local.get $n))
        (then (if (i64.eqz (i64.load align=1 (i32.add (local.get $lens) (local.get $i))))
          (then (local.set $i (i32.add (local.get $i) (i32.const 8))) (br $l)))))
      (if (local.tee $len (i32.and (i32.load8_u (i32.add (local.get $lens) (local.get $i))) (i32.const 15)))
        (then
          (local.set $p (i32.add (i32.const %OFFS%) (i32.shl (local.get $len) (i32.const 1))))
          (local.set $t (i32.load16_u (local.get $p)))
          (i32.store16 (i32.add (local.get $sym) (i32.shl (local.get $t) (i32.const 1))) (local.get $i))
          (i32.store16 (local.get $p) (i32.add (local.get $t) (i32.const 1)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    ;; r = clamp(max, 1, root)
    (if (i32.gt_u (local.get $max) (local.get $root)) (then (local.set $max (local.get $root))))
    (if (i32.eqz (local.get $max)) (then (local.set $max (i32.const 1))))
    (i32.store (local.get $maskp) (i32.sub (i32.shl (i32.const 1) (local.get $max)) (i32.const 1)))
    ;; seed entry: "slow path" (0) for a complete code, "invalid, 1 bit" for an allowed incomplete one
    (i32.store (local.get $fast) (select (i32.const %F_BAD%+1) (i32.const 0) (i32.gt_s (local.get $left) (i32.const 0))))
    (local.set $cur (i32.const 4))            ;; bytes of the table that are valid
    (local.set $len (i32.const 1))
    (loop $ll
      ;; double: [0, cur) -> [cur, 2*cur)
      (if (i32.lt_u (local.get $cur) (i32.const 64))
        (then
          (local.set $t (i32.const 0))
          (loop $d
            (i32.store (i32.add (i32.add (local.get $fast) (local.get $cur)) (local.get $t))
                       (i32.load (i32.add (local.get $fast) (local.get $t))))
            (br_if $d (i32.lt_u (local.tee $t (i32.add (local.get $t) (i32.const 4))) (local.get $cur)))))
;;@N         (else (memory.copy (i32.add (local.get $fast) (local.get $cur)) (local.get $fast) (local.get $cur))))
;;@S         (else
;;@S           ;; cur is a multiple of 16 here (64, 128, ...): copy with 16-byte loads/stores inside [0, 2*cur)
;;@S           (if (i32.and (i32.const %VDOUBLE%) (i32.le_u (local.get $cur) (i32.const 1024)))
;;@S             (then
;;@S               (local.set $t (i32.const 0))
;;@S               (loop $dv
;;@S                 (v128.store align=1 (i32.add (i32.add (local.get $fast) (local.get $cur)) (local.get $t))
;;@S                                     (v128.load align=1 (i32.add (local.get $fast) (local.get $t))))
;;@S                 (br_if $dv (i32.lt_u (local.tee $t (i32.add (local.get $t) (i32.const 16))) (local.get $cur)))))
;;@S             (else (memory.copy (i32.add (local.get $fast) (local.get $cur)) (local.get $fast) (local.get $cur))))))
      (local.set $cur (i32.shl (local.get $cur) (i32.const 1)))
      (local.set $c (i32.load16_u (i32.add (local.get $cnt) (i32.shl (local.get $len) (i32.const 1)))))
      (local.set $k (i32.const 0))
      (block $kb (loop $kl
        (br_if $kb (i32.ge_u (local.get $k) (local.get $c)))
        (i32.store (i32.add (local.get $fast) (i32.shl (local.get $huff) (i32.const 2)))
          (i32.or (local.get $len)
            (i32.load (i32.add (local.get $symtab)
              (i32.shl (i32.load16_u (i32.add (local.get $sym) (i32.shl (i32.add (local.get $idx) (local.get $k)) (i32.const 1)))) (i32.const 2))))))
        ;; backwards increment of the len-bit reversed code
        (local.set $incr (i32.shl (i32.const 1) (i32.sub (local.get $len) (i32.const 1))))
        (block $ib (loop $il
          (br_if $ib (i32.eqz (i32.and (local.get $huff) (local.get $incr))))
          (local.set $incr (i32.shr_u (local.get $incr) (i32.const 1)))
          (br $il)))
        (local.set $huff (select
          (i32.add (i32.and (local.get $huff) (i32.sub (local.get $incr) (i32.const 1))) (local.get $incr))
          (i32.const 0) (local.get $incr)))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br $kl)))
      (local.set $idx (i32.add (local.get $idx) (local.get $c)))
      (br_if $ll (i32.le_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (local.get $max))))
    (select (i32.const 3) (i32.const 0) (i32.gt_s (local.get $left) (i32.const 0))))

  ;; ---- canonical decode for codes longer than the root table ----------
  ;; Uses only the low $avail bits of $bits.  Returns
  ;;   sym | len<<16   decoded       -1 need more bits       -2 no such code
  ;; Bound: index + (code-first) < index + count <= nsym, so the load is
  ;; inside the sym array filled by $build.
  (func $slowsym (param $cnt i32) (param $sym i32) (param $bits i32) (param $avail i32) (result i32)
    (local $len i32) (local $code i32) (local $first i32) (local $index i32) (local $count i32)
    (local.set $len (i32.const 1))
    (loop $l
      (if (i32.gt_u (local.get $len) (local.get $avail)) (then (return (i32.const -1))))
      (local.set $code (i32.or (local.get $code) (i32.and (local.get $bits) (i32.const 1))))
      (local.set $bits (i32.shr_u (local.get $bits) (i32.const 1)))
      (local.set $count (i32.load16_u (i32.add (local.get $cnt) (i32.shl (local.get $len) (i32.const 1)))))
      (if (i32.lt_s (i32.sub (local.get $code) (local.get $count)) (local.get $first))
        (then (return (i32.or (i32.shl (local.get $len) (i32.const 16))
          (i32.load16_u (i32.add (local.get $sym)
            (i32.shl (i32.add (local.get $index) (i32.sub (local.get $code) (local.get $first))) (i32.const 1))))))))
      (local.set $index (i32.add (local.get $index) (local.get $count)))
      (local.set $first (i32.shl (i32.add (local.get $first) (local.get $count)) (i32.const 1)))
      (local.set $code (i32.shl (local.get $code) (i32.const 1)))
      (br_if $l (i32.le_u (local.tee $len (i32.add (local.get $len) (i32.const 1))) (i32.const 15))))
    (i32.const -2))

  ;; ---- careful-path symbol decode --------------------------------------
  ;; Looks at the low $avail bits only.  Returns a full entry (with its
  ;; code length <= avail), or 0 when more bits are needed.  An entry found
  ;; at the zero-padded index is trusted only if its length <= avail: then
  ;; the code is determined by real bits alone (prefix property).
  (func $decode (param $fast i32) (param $mask i32) (param $cnt i32) (param $sym i32)
                (param $symtab i32) (param $bits i32) (param $avail i32) (result i32)
    (local $e i32)
    (local.set $e (i32.load (i32.add (local.get $fast) (i32.shl (i32.and (local.get $bits) (local.get $mask)) (i32.const 2)))))
    (if (local.get $e)
      (then (return (select (local.get $e) (i32.const 0)
                            (i32.le_u (i32.and (local.get $e) (i32.const 255)) (local.get $avail))))))
;;@I     (global.set $c_slowmiss (i64.add (global.get $c_slowmiss) (i64.const 1)))
    (local.set $e (call $slowsym (local.get $cnt) (local.get $sym) (local.get $bits) (local.get $avail)))
    (if (i32.eq (local.get $e) (i32.const -1)) (then (return (i32.const 0))))
    (if (i32.eq (local.get $e) (i32.const -2)) (then (return (i32.const %F_BAD%+1))))
    (i32.or (i32.shr_u (local.get $e) (i32.const 16))
            (i32.load (i32.add (local.get $symtab) (i32.shl (i32.and (local.get $e) (i32.const 0xffff)) (i32.const 2))))))

  ;; ---- deferred distance table of the current dynamic block ------------
  ;; Same arguments as the validating call in ST_DYNLENS, which returned 0
  ;; or 3, so this cannot fail.
  (func $dist_now
    (drop (call $build (i32.add (i32.const %LENS%) (global.get $nlen)) (global.get $ndist)
                       (i32.const %DYN%+%T_DCNT%) (i32.const %DYN%+%T_DSYM%)
                       (i32.const %DYN%+%T_DFAST%) (i32.const %DROOT%) (i32.const %DSYMTAB%) (i32.const %DYN%+%T_DMASK%) (i32.const 0)))
;;@I     (global.set $c_distbuilt (i64.add (global.get $c_distbuilt) (i64.const 1)))
    (global.set $dlazy (i32.const 0)))

  ;; ---- account finished output: Adler-32 and total --------------------
  (func $flush (param $wp i32)
    (local $n i32)
    (if (local.tee $n (i32.sub (local.get $wp) (global.get $ck)))
      (then
        (if (i32.eqz (global.get $fmt))
          (then (global.set $adler (call $adler32 (global.get $adler) (global.get $ck) (local.get $n)))))
        (if (i32.eq (global.get $fmt) (i32.const %FMT_GZIP%))
          (then (global.set $adler (call $crc32 (global.get $adler) (global.get $ck) (local.get $n)))))
        (global.set $tout (i64.add (global.get $tout) (i64.extend_i32_u (local.get $n))))
        (global.set $ck (local.get $wp)))))

  ;; ---- CRC-32 of the low n bytes of w (gzip header), pre-inversion form
  (func $crcw (param $c i32) (param $w i64) (param $n i32) (result i32)
    (loop $l
      (local.set $c (i32.xor (i32.shr_u (local.get $c) (i32.const 8))
        (i32.load (i32.add (i32.const %CRCTAB%) (i32.shl (i32.and (i32.xor (local.get $c) (i32.wrap_i64 (local.get $w))) (i32.const 255)) (i32.const 2))))))
      (local.set $w (i64.shr_u (local.get $w) (i64.const 8)))
      (br_if $l (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (local.get $c))

  ;; ---- start a new stream (the input cursor is left alone) ------------
  ;; fmt: FMT_ZLIB / FMT_RAW / FMT_GZIP (anything else is treated as zlib)
  ;; flags: 1 CRC-32 of consumed input, 2 discard output, 4 exact size
  (func $inf_reset (param $fmt i32) (param $flags i32) (param $expect i64)
    (if (i32.gt_u (local.get $fmt) (i32.const 2)) (then (local.set $fmt (i32.const 0))))
    (global.set $err (i32.const 0))
    (global.set $fmt (local.get $fmt))
    (global.set $crcin (i32.and (local.get $flags) (i32.const 1)))
    (global.set $discard (i32.and (i32.shr_u (local.get $flags) (i32.const 1)) (i32.const 1)))
    (global.set $exact (i32.and (i32.shr_u (local.get $flags) (i32.const 2)) (i32.const 1)))
    (global.set $icrc (i32.const 0))
    (global.set $st (i32.const %ST_ZHEAD%)) (global.set $need (i32.const 16))
    (global.set $adler (i32.const 1))
    (if (i32.eq (local.get $fmt) (i32.const %FMT_RAW%))
      (then (global.set $st (i32.const %ST_BLK%)) (global.set $need (i32.const 3))))
    (if (i32.eq (local.get $fmt) (i32.const %FMT_GZIP%))
      (then (global.set $st (i32.const %ST_GZ0%)) (global.set $need (i32.const 32)) (global.set $adler (i32.const 0))))
    (global.set $bb (i64.const 0)) (global.set $bc (i32.const 0))
    (global.set $wp (i32.const %WB%)) (global.set $ck (i32.const %WB%))
    (global.set $optr (i32.const %WB%)) (global.set $olen (i32.const 0))
    (global.set $tout (i64.const 0)) (global.set $tin (i64.const 0))
    (global.set $expect (local.get $expect))
    (global.set $last (i32.const 0)) (global.set $blen (i32.const 0)) (global.set $dlazy (i32.const 0)))

  ;; result block: everything the host reads after a step
  (func $res_out (param $rc i32)
    (i32.store (i32.const %RES%) (global.get $ip))
    (i32.store (i32.const %RES%+4) (global.get $iend))
    (i32.store (i32.const %RES%+8) (global.get $optr))
    (i32.store (i32.const %RES%+12) (global.get $olen))
    (i64.store (i32.const %RES%+16) (global.get $tin))
    (i64.store (i32.const %RES%+24) (global.get $tout))
    (i32.store (i32.const %RES%+32) (global.get $icrc))
    (i32.store (i32.const %RES%+36) (global.get $adler))
    (i32.store (i32.const %RES%+40) (local.get $rc)))

  ;; =====================================================================
  ;; $inflate: one bounded step.
  ;;   consumes at most $budget input bytes and produces at most
  ;;   min($budget, room in WB) output bytes, then returns
  ;;     S_DONE  stream finished (trailer verified in zlib mode)
  ;;     S_INPUT input region is empty and more is needed
  ;;     S_AGAIN budget/output room exhausted; take the output, call again
  ;;     < 0     error (sticky)
  ;; Output of the call is [optr, optr+olen) inside WB.
  ;;
  ;; Invariants (see REPORT.md for the full argument):
  ;;  I1  IN <= ip <= iend_local <= $iend <= IN_END
  ;;  I2  WB <= wp <= send <= oend <= WLIMIT   (careful path writes < send)
  ;;  I3  bits of bb at positions >= bc are zero outside the fast loop
  ;;  I4  a match source wp-dist >= WB because dist <= wp-WB is checked
  ;;      (and after a slide wp-WB >= WHIST >= any dist)
  ;;  I5  fast loop: ip <= iend-8 before the 8-byte load, wp <= oend-296
  ;;      before an iteration that writes at most 16+258+15 = 289 bytes
  ;; =====================================================================
  (func $inflate (param $budget i32) (result i32)
    (local $bb i64) (local $bc i32) (local $ip i32) (local $iend i32) (local $ifast i32) (local $ip0 i32)
    (local $wp i32) (local $oend i32) (local $send i32) (local $ofast i32) (local $xend i32) (local $wp0 i32)
    (local $st i32) (local $need i32) (local $rc i32) (local $e i32) (local $n i32) (local $x i32)
    (local $len i32) (local $d i32) (local $src i32) (local $end i32) (local $ipf i32)
    (local $gb i32) (local $lfast i32) (local $dfast i32) (local $lmask i32) (local $dmask i32) (local $ts i32) (local $rem i64) (local $w i64) (local $tot i32)
;;@S     (local $v v128)

    (if (global.get $err) (then (global.set $olen (i32.const 0)) (call $res_out (global.get $err)) (return (global.get $err))))
    (if (i32.eq (global.get $st) (i32.const %ST_DONE%))
      (then (global.set $olen (i32.const 0)) (call $res_out (i32.const %S_DONE%)) (return (i32.const %S_DONE%))))
;;@I     (global.set $c_steps (i64.add (global.get $c_steps) (i64.const 1)))
    ;; budget in [1, 2^28] so that pointer + budget cannot wrap
    (if (i32.eqz (local.get $budget)) (then (local.set $budget (i32.const 1))))
    (if (i32.gt_u (local.get $budget) (i32.const 0x10000000)) (then (local.set $budget (i32.const 0x10000000))))

    (local.set $wp (global.get $wp))
    ;; slide: the host has taken [optr,optr+olen) of the previous call, so
    ;; only the last WHIST bytes matter.  room < SLIDE_MIN implies
    ;; wp - WB > WHIST, hence the source range [wp-WHIST, wp) is inside WB.
    (if (i32.lt_u (i32.sub (i32.const %WLIMIT%) (local.get $wp)) (i32.const %SLIDE_MIN%))
      (then
        (memory.copy (i32.const %WB%) (i32.sub (local.get $wp) (i32.const %WHIST%)) (i32.const %WHIST%))
        (local.set $wp (i32.const %WB%+%WHIST%))
;;@I         (global.set $c_slides (i64.add (global.get $c_slides) (i64.const 1)))
        (global.set $ck (local.get $wp))))
    (local.set $wp0 (local.get $wp))
    (local.set $oend (i32.add (local.get $wp) (local.get $budget)))
    (if (i32.gt_u (local.get $oend) (i32.const %WLIMIT%)) (then (local.set $oend (i32.const %WLIMIT%))))
    ;; xend: write position at which the expected size is reached
    (local.set $xend (i32.const 0x7fffffff))
    (if (i64.ge_s (global.get $expect) (i64.const 0))
      (then
        (local.set $rem (i64.sub (global.get $expect) (global.get $tout)))
        (if (i64.lt_u (local.get $rem) (i64.const 0x10000000))
          (then (local.set $xend (i32.add (local.get $wp) (i32.wrap_i64 (local.get $rem))))))))
    (local.set $send (select (local.get $oend) (local.get $xend) (i32.lt_u (local.get $oend) (local.get $xend))))
    (local.set $ofast (i32.sub (local.get $oend) (i32.const %FAST_OUT%)))
    (local.set $ip (global.get $ip))
    (local.set $ip0 (local.get $ip))
    (local.set $iend (i32.add (local.get $ip) (local.get $budget)))
    (if (i32.gt_u (local.get $iend) (global.get $iend)) (then (local.set $iend (global.get $iend))))
    (local.set $ifast (i32.sub (local.get $iend) (i32.const %FAST_IN%)))
    (local.set $bb (global.get $bb)) (local.set $bc (global.get $bc))
    (local.set $st (global.get $st)) (local.set $need (global.get $need))
    (local.set $gb (i32.const 1))
    (local.set $ts (global.get $ts))

    (block $out
     (block $fail
      (block $outfull
       (block $needin
        (loop $top
          ;; ---- generic bit pull ----------------------------------------
          ;; If the state needs more bits: with >= 8 unread input bytes do
          ;; one 8-byte refill (bc becomes >= 56 >= any need, which is at
          ;; most 48); otherwise pull single bytes and stop with "need
          ;; input" when they run out.  The refill may buffer whole bytes
          ;; the stream does not need; they are handed back when the step
          ;; returns (see the epilogue), so the reported position is exact.
          (if (i32.lt_u (local.get $bc) (local.get $need))
            (then
              (if (i32.le_u (local.get $ip) (local.get $ifast))
                (then
                  (local.set $bb (i64.or (local.get $bb)
                    (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
                  (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.sub (i32.const 63) (local.get $bc)) (i32.const 3))))
                  (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
                  ;; keep I3: clear the bits above bc that the load also set
                  (local.set $bb (i64.and (local.get $bb)
                    (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $bc))) (i64.const 1)))))
                (else
                  (loop $pull
                    (br_if $needin (i32.eq (local.get $ip) (local.get $iend)))
                    (local.set $bb (i64.or (local.get $bb)
                      (i64.shl (i64.load8_u (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
                    (local.set $ip (i32.add (local.get $ip) (i32.const 1)))
                    (br_if $pull (i32.lt_u (local.tee $bc (i32.add (local.get $bc) (i32.const 8))) (local.get $need))))))))

          (block $s_gzlen (block $s_gzhcrc (block $s_gzstr (block $s_gzextra (block $s_gzxlen (block $s_gznext (block $s_gz1 (block $s_gz0
          (block $s_done (block $s_check (block $s_blkend (block $s_match (block $s_distext (block $s_dist
          (block $s_lenext (block $s_len (block $s_dynlens (block $s_clens (block $s_dynhdr (block $s_copy
          (block $s_slen (block $s_blk (block $s_zhead
            (br_table $s_zhead $s_blk $s_slen $s_copy $s_dynhdr $s_clens $s_dynlens $s_len $s_lenext
                      $s_dist $s_distext $s_match $s_blkend $s_check $s_done
                      $s_gz0 $s_gz1 $s_gznext $s_gzxlen $s_gzextra $s_gzstr $s_gzhcrc $s_gzlen $s_done (local.get $st)))

          ;; ---- ST_ZHEAD (need 16): RFC 1950 CMF/FLG --------------------
          (local.set $e (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 0xffff)))
          (local.set $rc (i32.const %E_ZHDR%))
          (br_if $fail (i32.ne (i32.and (local.get $e) (i32.const 15)) (i32.const 8)))          ;; CM = deflate
          (br_if $fail (i32.gt_u (i32.and (i32.shr_u (local.get $e) (i32.const 4)) (i32.const 15)) (i32.const 7))) ;; window <= 32K
          (br_if $fail (i32.rem_u (i32.or (i32.shl (i32.and (local.get $e) (i32.const 255)) (i32.const 8))
                                          (i32.shr_u (local.get $e) (i32.const 8))) (i32.const 31)))  ;; FCHECK
          (local.set $rc (i32.const %E_FDICT%))
          (br_if $fail (i32.and (local.get $e) (i32.const 0x2000)))                              ;; FDICT
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 16)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 16)))
          (local.set $st (i32.const %ST_BLK%)) (local.set $need (i32.const 3))
          (br $top))

          ;; ---- ST_BLK (need 3): block header ---------------------------
          (local.set $e (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 7)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 3)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 3)))
          (global.set $last (i32.and (local.get $e) (i32.const 1)))
          (global.set $dlazy (i32.const 0))
          (local.set $e (i32.shr_u (local.get $e) (i32.const 1)))
          (if (i32.eqz (local.get $e))
            (then ;; stored: skip to the byte boundary, then LEN/NLEN
;;@I               (global.set $c_stored (i64.add (global.get $c_stored) (i64.const 1)))
              (local.set $n (i32.and (local.get $bc) (i32.const 7)))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
              (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
              (local.set $st (i32.const %ST_SLEN%)) (local.set $need (i32.const 32))
              (br $top)))
          (if (i32.eq (local.get $e) (i32.const 1))
            (then
;;@I               (global.set $c_fixed (i64.add (global.get $c_fixed) (i64.const 1)))
              (local.set $ts (i32.const %FIXED%))
              (local.set $st (i32.const %ST_LEN%)) (local.set $need (i32.const 0))
              (br $top)))
          (local.set $rc (i32.const %E_BTYPE%))
          (br_if $fail (i32.eq (local.get $e) (i32.const 3)))
;;@I           (global.set $c_dyn (i64.add (global.get $c_dyn) (i64.const 1)))
          (local.set $st (i32.const %ST_DYNHDR%)) (local.set $need (i32.const 14))
          (br $top))

          ;; ---- ST_SLEN (need 32): LEN, NLEN ----------------------------
          (local.set $e (i32.wrap_i64 (local.get $bb)))
          (local.set $rc (i32.const %E_STORED%))
          (br_if $fail (i32.ne (i32.xor (i32.and (local.get $e) (i32.const 0xffff)) (i32.const 0xffff))
                               (i32.shr_u (local.get $e) (i32.const 16))))
          (global.set $blen (i32.and (local.get $e) (i32.const 0xffff)))
          ;; The stored bytes are copied straight from the input, so the bit
          ;; buffer must be empty: bc - 32 is a multiple of 8 (the block
          ;; header was followed by a skip to the byte boundary) and those
          ;; whole bytes are the newest ones read in this call (see the
          ;; hand-back argument at the epilogue), so un-read them.
          (local.set $n (i32.shr_u (i32.sub (local.get $bc) (i32.const 32)) (i32.const 3)))
          (if (i32.gt_u (local.get $n) (i32.sub (local.get $ip) (local.get $ip0)))
            (then (local.set $n (i32.sub (local.get $ip) (local.get $ip0)))))
          (local.set $ip (i32.sub (local.get $ip) (local.get $n)))
          (local.set $bb (i64.const 0)) (local.set $bc (i32.const 0))
          (local.set $st (i32.const %ST_COPY%)) (local.set $need (i32.const 0))
          (br $top))

          ;; ---- ST_COPY: stored bytes, input -> window ------------------
          ;; n <= iend-ip and n <= send-wp, so both ranges stay in region.
          (if (i32.eqz (global.get $blen))
            (then (local.set $st (i32.const %ST_BLKEND%)) (br $top)))
          (local.set $n (global.get $blen))
          (if (i32.gt_u (local.get $n) (i32.sub (local.get $iend) (local.get $ip)))
            (then (local.set $n (i32.sub (local.get $iend) (local.get $ip)))))
          (br_if $needin (i32.eqz (local.get $n)))
          (if (i32.gt_u (local.get $n) (i32.sub (local.get $send) (local.get $wp)))
            (then (local.set $n (i32.sub (local.get $send) (local.get $wp)))))
          (br_if $outfull (i32.eqz (local.get $n)))
          (memory.copy (local.get $wp) (local.get $ip) (local.get $n))
          (local.set $wp (i32.add (local.get $wp) (local.get $n)))
          (local.set $ip (i32.add (local.get $ip) (local.get $n)))
          (global.set $blen (i32.sub (global.get $blen) (local.get $n)))
          (br $top))

          ;; ---- ST_DYNHDR (need 14): HLIT, HDIST, HCLEN -----------------
          (local.set $e (i32.wrap_i64 (local.get $bb)))
          (global.set $nlen (i32.add (i32.and (local.get $e) (i32.const 31)) (i32.const 257)))
          (global.set $ndist (i32.add (i32.and (i32.shr_u (local.get $e) (i32.const 5)) (i32.const 31)) (i32.const 1)))
          (global.set $ncode (i32.add (i32.and (i32.shr_u (local.get $e) (i32.const 10)) (i32.const 15)) (i32.const 4)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 14)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 14)))
          (local.set $rc (i32.const %E_COUNTS%))
          (br_if $fail (i32.gt_u (global.get $nlen) (i32.const 286)))
          (br_if $fail (i32.gt_u (global.get $ndist) (i32.const 30)))
          (global.set $have (i32.const 0))
          (memory.fill (i32.const %CLENS%) (i32.const 0) (i32.const 19))
          (local.set $st (i32.const %ST_CLENS%)) (local.set $need (i32.const 3))
          (br $top))

          ;; ---- ST_CLENS (need 3): code-length-code lengths -------------
          ;; have < ncode <= 19 so ORDER[have] is inside the 19-byte table
          ;; and its value (0..18) indexes CLENS.
          (loop $cl
            (if (i32.lt_u (local.get $bc) (i32.const 3)) (then (br $top)))   ;; need is 3: pull and come back
            (i32.store8 (i32.add (i32.const %CLENS%) (i32.load8_u (i32.add (i32.const %ORDER%) (global.get $have))))
                        (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 7)))
            (local.set $bb (i64.shr_u (local.get $bb) (i64.const 3)))
            (local.set $bc (i32.sub (local.get $bc) (i32.const 3)))
            (global.set $have (i32.add (global.get $have) (i32.const 1)))
            (br_if $cl (i32.lt_u (global.get $have) (global.get $ncode))))
          ;; Reuse CLFAST if these 19 lengths equal the ones it was built from
          ;; (PCLENS; valid only while $clok).  CLENS/PCLENS bytes 19..31 are
          ;; never written, so comparing 20 bytes compares the 19 lengths.
          (if (i32.eqz (i32.and (i32.and (i32.const %REUSE_CL%) (global.get $clok))
                (i32.and (i64.eq (i64.load (i32.const %CLENS%)) (i64.load (i32.const %PCLENS%)))
                  (i32.and (i64.eq (i64.load (i32.const %CLENS%+8)) (i64.load (i32.const %PCLENS%+8)))
                           (i32.eq (i32.load (i32.const %CLENS%+16)) (i32.load (i32.const %PCLENS%+16)))))))
            (then
              (global.set $clok (i32.const 0))
              (local.set $rc (i32.const %E_CLSET%))
              (br_if $fail (call $build (i32.const %CLENS%) (i32.const 19) (i32.const %CLCNT%) (i32.const %CLSYM%)
                                        (i32.const %CLFAST%) (i32.const 7) (i32.const %CLSYMTAB%) (i32.const %CLMASK%) (i32.const 0)))
              (i64.store (i32.const %PCLENS%) (i64.load (i32.const %CLENS%)))
              (i64.store (i32.const %PCLENS%+8) (i64.load (i32.const %CLENS%+8)))
              (i32.store (i32.const %PCLENS%+16) (i32.load (i32.const %CLENS%+16)))
              (global.set $clok (i32.const 1)))
;;@I             (else (global.set $c_clreuse (i64.add (global.get $c_clreuse) (i64.const 1))))
          )
          (global.set $have (i32.const 0))
          (local.set $st (i32.const %ST_DYNLENS%)) (local.set $need (i32.const 0))
          (br $top))

          ;; ---- ST_DYNLENS: literal/length + distance code lengths ------
          ;; The code-length code is complete with max length <= 7 = root, so
          ;; CLFAST (indexed through CLMASK) has no zero entries.  have < nlen+ndist <= 316 on entry
          ;; and a repeat is rejected unless have+rep <= nlen+ndist, so all
          ;; writes are inside LENS (320 bytes).
          (loop $dl
          (local.set $e (i32.load (i32.add (i32.const %CLFAST%) (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (i32.load (i32.const %CLMASK%))) (i32.const 2)))))
          (local.set $n (i32.and (local.get $e) (i32.const 255)))     ;; code length
          (local.set $x (i32.shr_u (local.get $e) (i32.const 16)))    ;; symbol 0..18
          (local.set $len (i32.const 0))                               ;; extra bits
          (if (i32.ge_u (local.get $x) (i32.const 16))
            (then (local.set $len (select (i32.const 2) (select (i32.const 3) (i32.const 7) (i32.eq (local.get $x) (i32.const 17)))
                                          (i32.eq (local.get $x) (i32.const 16))))))
          ;; Not enough real bits?  While the code itself is undetermined
          ;; (n > bc) ask for one more byte only -- the entry may be a wrong
          ;; zero-padded guess; once n <= bc the entry is exact and so is
          ;; the total need n+len.  This never buffers an unneeded byte.
          (if (i32.lt_u (local.get $bc) (local.get $n))
            (then (local.set $need (i32.add (local.get $bc) (i32.const 1))) (br $top)))
          (if (i32.lt_u (local.get $bc) (i32.add (local.get $n) (local.get $len)))
            (then (local.set $need (i32.add (local.get $n) (local.get $len))) (br $top)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
          (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
          (local.set $need (i32.const 0))
          (if (i32.lt_u (local.get $x) (i32.const 16))
            (then
              (i32.store8 (i32.add (i32.const %LENS%) (global.get $have)) (local.get $x))
              (global.set $have (i32.add (global.get $have) (i32.const 1))))
            (else
              (local.set $d (i32.and (i32.wrap_i64 (local.get $bb)) (i32.sub (i32.shl (i32.const 1) (local.get $len)) (i32.const 1))))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $len))))
              (local.set $bc (i32.sub (local.get $bc) (local.get $len)))
              (local.set $rc (i32.const %E_REPEAT%))
              (local.set $e (i32.const 0))                 ;; value to repeat
              (if (i32.eq (local.get $x) (i32.const 16))
                (then
                  (br_if $fail (i32.eqz (global.get $have)))
                  (local.set $e (i32.load8_u (i32.add (i32.const %LENS%-1) (global.get $have))))
                  (local.set $d (i32.add (local.get $d) (i32.const 3))))
                (else
                  (local.set $d (i32.add (local.get $d) (select (i32.const 3) (i32.const 11) (i32.eq (local.get $x) (i32.const 17)))))))
              (br_if $fail (i32.gt_u (i32.add (global.get $have) (local.get $d)) (i32.add (global.get $nlen) (global.get $ndist))))
              (memory.fill (i32.add (i32.const %LENS%) (global.get $have)) (local.get $e) (local.get $d))
              (global.set $have (i32.add (global.get $have) (local.get $d)))))
          (br_if $dl (i32.lt_u (global.get $have) (i32.add (global.get $nlen) (global.get $ndist)))))
          ;; all lengths read: validate like zlib and build both tables
          (local.set $rc (i32.const %E_NOEOB%))
          (br_if $fail (i32.eqz (i32.load8_u (i32.const %LENS%+256))))
          (local.set $rc (i32.const %E_LSET%))
          (local.set $e (call $build (i32.const %LENS%) (global.get $nlen) (i32.const %DYN%+%T_LCNT%) (i32.const %DYN%+%T_LSYM%)
                                     (i32.const %DYN%+%T_LFAST%) (i32.const %LROOT%) (i32.const %LSYMTAB%) (i32.const %DYN%+%T_LMASK%) (i32.const 0)))
          (br_if $fail (i32.or (i32.eq (local.get $e) (i32.const 1)) (i32.eq (local.get $e) (i32.const 2))))
          (local.set $rc (i32.const %E_DSET%))
          (local.set $e (call $build (i32.add (i32.const %LENS%) (global.get $nlen)) (global.get $ndist)
                                     (i32.const %DYN%+%T_DCNT%) (i32.const %DYN%+%T_DSYM%)
                                     (i32.const %DYN%+%T_DFAST%) (i32.const %DROOT%) (i32.const %DSYMTAB%) (i32.const %DYN%+%T_DMASK%) (i32.const %LAZY_DIST%)))
          (br_if $fail (i32.or (i32.eq (local.get $e) (i32.const 1)) (i32.eq (local.get $e) (i32.const 2))))
          ;; LAZY_DIST: the set is validated; the table itself is built by
          ;; $dist_now at the block's first distance code.  Until then the
          ;; one-entry table {0 = "slow path"} with mask 0 routes every
          ;; lookup to the place that checks $dlazy.  LENS, $nlen and $ndist
          ;; stay untouched until the next dynamic header, i.e. beyond the
          ;; end of this block.
          (if (i32.const %LAZY_DIST%)
            (then
              (global.set $dlazy (i32.const 1))
              (i32.store (i32.const %DYN%+%T_DMASK%) (i32.const 0))
              (i32.store (i32.const %DYN%+%T_DFAST%) (i32.const 0))))
          (local.set $ts (i32.const %DYN%))
          (local.set $st (i32.const %ST_LEN%))
          (br $top))

          ;; ---- ST_LEN: literal/length symbol ---------------------------
          ;; ts is FIXED or DYN; the masks were stored by $build and are
          ;; <= 2^LROOT-1 / 2^DROOT-1, so masked indexes stay in the tables.
          (local.set $lfast (i32.add (local.get $ts) (i32.const %T_LFAST%)))
          (local.set $lmask (i32.load (i32.add (local.get $ts) (i32.const %T_LMASK%))))
          (if (i32.and (i32.le_u (local.get $ip) (local.get $ifast)) (i32.le_u (local.get $wp) (local.get $ofast)))
           (then
            ;; ================= FAST LOOP =================================
            ;; Entered only with >= 8 input bytes and >= FAST_OUT (296) bytes of room.
            ;; Each iteration: refill to >= 56 bits (one unaligned 8-byte
            ;; load), then decode up to 16 literals (only while >= 48 bits
            ;; remain) and at most one length/distance pair (<= 15+5+15+13
            ;; = 48 bits) or end-of-block.  Writes per iteration <= 16 + 258
            ;; + 15 (chunk overshoot) = 289 < FAST_OUT.
            (local.set $dfast (i32.add (local.get $ts) (i32.const %T_DFAST%)))
            (local.set $dmask (i32.load (i32.add (local.get $ts) (i32.const %T_DMASK%))))
            (local.set $ipf (local.get $ip))
            (local.set $rc (i32.const 0))
            (block $fl_exit
             (loop $fl
              (br_if $fl_exit (i32.gt_u (local.get $ip) (local.get $ifast)))
              (br_if $fl_exit (i32.gt_u (local.get $wp) (local.get $ofast)))
              ;; refill: bytes at ip.. are OR-ed in above the bc valid bits;
              ;; (63-bc)>>3 whole bytes become valid; the rest of the loaded
              ;; word is the same data the next refill ORs in again.
              (local.set $bb (i64.or (local.get $bb)
                (i64.shl (i64.load align=1 (local.get $ip)) (i64.extend_i32_u (local.get $bc)))))
              (local.set $ip (i32.add (local.get $ip) (i32.shr_u (i32.sub (i32.const 63) (local.get $bc)) (i32.const 3))))
              (local.set $bc (i32.or (local.get $bc) (i32.const 56)))
              (local.set $e (i32.load (i32.add (local.get $lfast)
                (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $lmask)) (i32.const 2)))))
              (loop $redo
;;@I                 (global.set $c_fastsym (i64.add (global.get $c_fastsym) (i64.const 1)))
                (if (i32.and (local.get $e) (i32.const %F_LIT%))
                  (then
                    (local.set $n (i32.and (local.get $e) (i32.const 255)))
                    (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
                    (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
                    (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 16)))
                    (local.set $wp (i32.add (local.get $wp) (i32.const 1)))
                    ;; While >= 48 valid bits remain, the next symbol (even a
                    ;; full length/distance pair) needs no refill.  A literal
                    ;; uses >= 1 bit and bc <= 63 after a refill, so at most 16
                    ;; literals are chained per refill (FAST_OUT accounts for it).
                    (if (i32.ge_u (local.get $bc) (i32.const %CHAIN_MIN%))
                      (then
                        (local.set $e (i32.load (i32.add (local.get $lfast)
                          (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $lmask)) (i32.const 2)))))
                        (br $redo)))
                    (br $fl)))
                (if (i32.and (local.get $e) (i32.const %F_BASE%))
                  (then
                    (local.set $n (i32.and (local.get $e) (i32.const 255)))
                    (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
                    (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
                    (local.set $x (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15)))
                    (local.set $len (i32.add (i32.shr_u (local.get $e) (i32.const 16))
                      (i32.and (i32.wrap_i64 (local.get $bb)) (i32.sub (i32.shl (i32.const 1) (local.get $x)) (i32.const 1)))))
                    (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $x))))
                    (local.set $bc (i32.sub (local.get $bc) (local.get $x)))
                    ;; distance symbol
                    (local.set $e (i32.load (i32.add (local.get $dfast)
                      (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $dmask)) (i32.const 2)))))
                    (if (i32.and (i32.eqz (local.get $e)) (global.get $dlazy))
                      (then ;; first distance code of this dynamic block (ts is DYN: FIXED has no 0 entries)
                        (call $dist_now)
                        (local.set $dmask (i32.load (i32.const %DYN%+%T_DMASK%)))
                        (local.set $e (i32.load (i32.add (local.get $dfast)
                          (i32.shl (i32.and (i32.wrap_i64 (local.get $bb)) (local.get $dmask)) (i32.const 2)))))))
                    (if (i32.eqz (local.get $e))
                      (then
;;@I                         (global.set $c_fastmiss (i64.add (global.get $c_fastmiss) (i64.const 1)))
                        (local.set $e (call $slowsym (i32.add (local.get $ts) (i32.const %T_DCNT%)) (i32.add (local.get $ts) (i32.const %T_DSYM%))
                                                     (i32.wrap_i64 (local.get $bb)) (i32.const 15)))
                        (if (i32.lt_s (local.get $e) (i32.const 0))
                          (then (local.set $rc (i32.const %E_DCODE%)) (br $fl_exit)))
                        (local.set $e (i32.or (i32.shr_u (local.get $e) (i32.const 16))
                          (i32.load (i32.add (i32.const %DSYMTAB%) (i32.shl (i32.and (local.get $e) (i32.const 31)) (i32.const 2))))))))
                    (if (i32.eqz (i32.and (local.get $e) (i32.const %F_BASE%)))
                      (then (local.set $rc (i32.const %E_DCODE%)) (br $fl_exit)))
                    (local.set $n (i32.and (local.get $e) (i32.const 255)))
                    (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
                    (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
                    (local.set $x (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15)))
                    (local.set $d (i32.add (i32.shr_u (local.get $e) (i32.const 16))
                      (i32.and (i32.wrap_i64 (local.get $bb)) (i32.sub (i32.shl (i32.const 1) (local.get $x)) (i32.const 1)))))
                    (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $x))))
                    (local.set $bc (i32.sub (local.get $bc) (local.get $x)))
                    ;; I4: reject distances beyond the bytes produced so far
                    (if (i32.gt_u (local.get $d) (i32.sub (local.get $wp) (i32.const %WB%)))
                      (then (local.set $rc (i32.const %E_FAR%)) (br $fl_exit)))
                    (local.set $src (i32.sub (local.get $wp) (local.get $d)))
                    (local.set $end (i32.add (local.get $wp) (local.get $len)))
;;@N                     (if (i32.ge_u (local.get $d) (i32.const 8))
;;@N                       (then
;;@N                         ;; 8 bytes at a time; src+8 <= wp so only finished
;;@N                         ;; bytes are read; overshoot < 8 bytes, below oend
;;@N                         (loop $c8
;;@N                           (i64.store align=1 (local.get $wp) (i64.load align=1 (local.get $src)))
;;@N                           (local.set $src (i32.add (local.get $src) (i32.const 8)))
;;@N                           (br_if $c8 (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 8))) (local.get $end)))))
;;@N                       (else
;;@N                         (if (i32.eq (local.get $d) (i32.const 1))
;;@N                           (then
;;@N                             (local.set $w (i64.mul (i64.load8_u (local.get $src)) (i64.const 0x0101010101010101)))
;;@N                             (loop $c1
;;@N                               (i64.store align=1 (local.get $wp) (local.get $w))
;;@N                               (br_if $c1 (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 8))) (local.get $end)))))
;;@N                           (else
;;@N                             (loop $cb
;;@N                               (i32.store8 (local.get $wp) (i32.load8_u (local.get $src)))
;;@N                               (local.set $src (i32.add (local.get $src) (i32.const 1)))
;;@N                               (br_if $cb (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 1))) (local.get $end))))))))
;;@S                     ;; SIMD copy.  By I5 end + 15 < oend: a 16-byte store that starts
;;@S                     ;; below end stops below oend.
;;@S                     (if (i32.ge_u (local.get $d) (i32.const 16))
;;@S                       (then
;;@S                         ;; src+16 <= wp: only finished bytes are read
;;@S                         (loop $c16
;;@S                           (v128.store align=1 (local.get $wp) (v128.load align=1 (local.get $src)))
;;@S                           (local.set $src (i32.add (local.get $src) (i32.const 16)))
;;@S                           (br_if $c16 (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 16))) (local.get $end)))))
;;@S                       (else
;;@S                         ;; 1 <= d <= 15: v[i] = src[i mod d] (period d).  The load
;;@S                         ;; covers [src, src+16) which is inside WB (src >= WB, src+16
;;@S                         ;; <= wp+15 < oend); PERM selects only the d finished bytes.
;;@S                         ;; Stores advance by STEP[d], a multiple of d, so the
;;@S                         ;; pattern phase is preserved.
;;@S                         (local.set $v (i8x16.swizzle (v128.load align=1 (local.get $src))
;;@S                           (v128.load (i32.add (i32.const %PERM%) (i32.shl (local.get $d) (i32.const 4))))))
;;@S                         (local.set $x (i32.load8_u (i32.add (i32.const %STEP%) (local.get $d))))
;;@S                         (loop $cp
;;@S                           (v128.store align=1 (local.get $wp) (local.get $v))
;;@S                           (br_if $cp (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (local.get $x))) (local.get $end))))))
                    (local.set $wp (local.get $end))
                    (br $fl)))
                (if (i32.eqz (local.get $e))
                  (then ;; code longer than the root table
;;@I                     (global.set $c_fastmiss (i64.add (global.get $c_fastmiss) (i64.const 1)))
;;@I                     (global.set $c_fastsym (i64.sub (global.get $c_fastsym) (i64.const 1)))
                    (local.set $e (call $slowsym (i32.add (local.get $ts) (i32.const %T_LCNT%)) (i32.add (local.get $ts) (i32.const %T_LSYM%))
                                                 (i32.wrap_i64 (local.get $bb)) (i32.const 15)))
                    (if (i32.lt_s (local.get $e) (i32.const 0))
                      (then (local.set $rc (i32.const %E_LCODE%)) (br $fl_exit)))
                    ;; symbol < 288 by construction; "% 512" keeps the load in LSYMTAB..DSYMTAB regardless
                    (local.set $e (i32.or (i32.shr_u (local.get $e) (i32.const 16))
                      (i32.load (i32.add (i32.const %LSYMTAB%) (i32.shl (i32.and (local.get $e) (i32.const 511)) (i32.const 2))))))
                    (br $redo))))
              (if (i32.and (local.get $e) (i32.const %F_EOB%))
                (then
                  (local.set $n (i32.and (local.get $e) (i32.const 255)))
                  (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
                  (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
                  (local.set $st (i32.const %ST_BLKEND%))
                  (br $fl_exit)))
              (local.set $rc (i32.const %E_LCODE%))))
            ;; leave the fast loop: restore I3 (bits above bc are zero)
            (local.set $bb (i64.and (local.get $bb)
              (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $bc))) (i64.const 1))))
            (local.set $need (i32.const 0))
            ;; expected-size guard has priority over any later error
            (if (i32.gt_u (local.get $wp) (local.get $xend))
              (then (local.set $wp (local.get $xend)) (local.set $rc (i32.const %E_LONG%)) (br $fail)))
            (br_if $fail (local.get $rc))
            ;; If the loop stopped on a guard, ST_LEN is re-entered with the
            ;; same ip/wp, the guard fails again and the careful path
            ;; takes over.
            (br $top)))
          ;; careful path
          (local.set $e (call $decode (local.get $lfast) (local.get $lmask)
                                      (i32.add (local.get $ts) (i32.const %T_LCNT%)) (i32.add (local.get $ts) (i32.const %T_LSYM%))
                                      (i32.const %LSYMTAB%) (i32.wrap_i64 (local.get $bb)) (local.get $bc)))
          (if (i32.eqz (local.get $e))
            (then (local.set $need (i32.add (local.get $bc) (i32.const 1))) (br $top)))
          (local.set $rc (i32.const %E_LCODE%))
          (br_if $fail (i32.and (local.get $e) (i32.const %F_BAD%)))
          (local.set $need (i32.const 0))
          (if (i32.and (local.get $e) (i32.const %F_LIT%))
            (then ;; room is checked before the bits are consumed
              (br_if $outfull (i32.eq (local.get $wp) (local.get $send)))
              (i32.store8 (local.get $wp) (i32.shr_u (local.get $e) (i32.const 16)))
              (local.set $wp (i32.add (local.get $wp) (i32.const 1)))))
;;@I           (global.set $c_slowsym (i64.add (global.get $c_slowsym) (i64.const 1)))
          (local.set $n (i32.and (local.get $e) (i32.const 255)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
          (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
          (br_if $top (i32.and (local.get $e) (i32.const %F_LIT%)))
          (if (i32.and (local.get $e) (i32.const %F_EOB%))
            (then (local.set $st (i32.const %ST_BLKEND%)) (br $top)))
          (global.set $blen (i32.shr_u (local.get $e) (i32.const 16)))
          (global.set $extra (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15)))
          (local.set $st (i32.const %ST_LENEXT%)) (local.set $need (global.get $extra))
          (br $top))

          ;; ---- ST_LENEXT (need extra) ----------------------------------
          (local.set $x (global.get $extra))
          (global.set $blen (i32.add (global.get $blen)
            (i32.and (i32.wrap_i64 (local.get $bb)) (i32.sub (i32.shl (i32.const 1) (local.get $x)) (i32.const 1)))))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $x))))
          (local.set $bc (i32.sub (local.get $bc) (local.get $x)))
          (local.set $st (i32.const %ST_DIST%)) (local.set $need (i32.const 0))
          (br $top))

          ;; ---- ST_DIST: distance symbol --------------------------------
          (if (i32.and (global.get $dlazy) (i32.eq (local.get $ts) (i32.const %DYN%))) (then (call $dist_now)))
          (local.set $e (call $decode (i32.add (local.get $ts) (i32.const %T_DFAST%)) (i32.load (i32.add (local.get $ts) (i32.const %T_DMASK%)))
                                      (i32.add (local.get $ts) (i32.const %T_DCNT%)) (i32.add (local.get $ts) (i32.const %T_DSYM%))
                                      (i32.const %DSYMTAB%) (i32.wrap_i64 (local.get $bb)) (local.get $bc)))
          (if (i32.eqz (local.get $e))
            (then (local.set $need (i32.add (local.get $bc) (i32.const 1))) (br $top)))
          (local.set $rc (i32.const %E_DCODE%))
          (br_if $fail (i32.eqz (i32.and (local.get $e) (i32.const %F_BASE%))))
          (local.set $n (i32.and (local.get $e) (i32.const 255)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
          (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
          (global.set $dist (i32.shr_u (local.get $e) (i32.const 16)))
          (global.set $extra (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 15)))
          (local.set $st (i32.const %ST_DISTEXT%)) (local.set $need (global.get $extra))
          (br $top))

          ;; ---- ST_DISTEXT (need extra) ---------------------------------
          (local.set $x (global.get $extra))
          (global.set $dist (i32.add (global.get $dist)
            (i32.and (i32.wrap_i64 (local.get $bb)) (i32.sub (i32.shl (i32.const 1) (local.get $x)) (i32.const 1)))))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $x))))
          (local.set $bc (i32.sub (local.get $bc) (local.get $x)))
          (local.set $rc (i32.const %E_FAR%))
          (br_if $fail (i32.gt_u (global.get $dist) (i32.sub (local.get $wp) (i32.const %WB%))))
          (local.set $st (i32.const %ST_MATCH%)) (local.set $need (i32.const 0))
          (br $top))

          ;; ---- ST_MATCH: copy blen bytes from wp-dist, resumable -------
          ;; 1 <= dist <= wp-WB (checked when dist was completed; a slide
          ;; keeps wp-WB >= WHIST >= dist), so src >= WB; n <= send-wp.
          (br_if $outfull (i32.eq (local.get $wp) (local.get $send)))
          (local.set $n (global.get $blen))
          (if (i32.gt_u (local.get $n) (i32.sub (local.get $send) (local.get $wp)))
            (then (local.set $n (i32.sub (local.get $send) (local.get $wp)))))
          (global.set $blen (i32.sub (global.get $blen) (local.get $n)))
          (local.set $src (i32.sub (local.get $wp) (global.get $dist)))
          (local.set $end (i32.add (local.get $wp) (local.get $n)))
          (loop $cb
            (i32.store8 (local.get $wp) (i32.load8_u (local.get $src)))
            (local.set $src (i32.add (local.get $src) (i32.const 1)))
            (br_if $cb (i32.lt_u (local.tee $wp (i32.add (local.get $wp) (i32.const 1))) (local.get $end))))
          (if (i32.eqz (global.get $blen)) (then (local.set $st (i32.const %ST_LEN%))))
          (br $top))

          ;; ---- ST_BLKEND: after end-of-block / stored data -------------
          (if (global.get $last)
            (then
              (local.set $n (i32.and (local.get $bc) (i32.const 7)))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.extend_i32_u (local.get $n))))
              (local.set $bc (i32.sub (local.get $bc) (local.get $n)))
              (local.set $st (i32.const %ST_CHECK%))
              (local.set $need (select (i32.const 0) (i32.const 32) (i32.eq (global.get $fmt) (i32.const %FMT_RAW%)))))
            (else (local.set $st (i32.const %ST_BLK%)) (local.set $need (i32.const 3))))
          (br $top))

          ;; ---- ST_CHECK (need 32 unless raw): size and output check ----
          (call $flush (local.get $wp))
          (local.set $rc (i32.const %E_SHORT%))
          (br_if $fail (i32.and (global.get $exact) (i64.ne (global.get $expect) (global.get $tout))))
          (local.set $rc (i32.const %E_CHECK%))
          (local.set $e (i32.wrap_i64 (local.get $bb)))
          (if (i32.eqz (global.get $fmt))
            (then
              ;; zlib: Adler-32, big-endian (bits were pulled LSB-first)
              (local.set $e (i32.or
                (i32.or (i32.shl (local.get $e) (i32.const 24)) (i32.shl (i32.and (local.get $e) (i32.const 0xff00)) (i32.const 8)))
                (i32.or (i32.and (i32.shr_u (local.get $e) (i32.const 8)) (i32.const 0xff00)) (i32.shr_u (local.get $e) (i32.const 24)))))
              (br_if $fail (i32.ne (local.get $e) (global.get $adler)))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.const 32)))
              (local.set $bc (i32.sub (local.get $bc) (i32.const 32)))))
          (if (i32.eq (global.get $fmt) (i32.const %FMT_GZIP%))
            (then
              ;; gzip: CRC-32 of the output, little-endian; ISIZE follows
              (br_if $fail (i32.ne (local.get $e) (global.get $adler)))
              (local.set $bb (i64.shr_u (local.get $bb) (i64.const 32)))
              (local.set $bc (i32.sub (local.get $bc) (i32.const 32)))
              (local.set $st (i32.const %ST_GZLEN%)) (local.set $need (i32.const 32))
              (br $top)))
          (local.set $st (i32.const %ST_DONE%)) (local.set $need (i32.const 0))
          (local.set $rc (i32.const %S_DONE%))
          (br $out))

          ;; ---- ST_DONE -------------------------------------------------
          (local.set $rc (i32.const %S_DONE%))
          (br $out))

          ;; ---- ST_GZ0 (need 32): ID1 ID2 CM FLG (RFC 1952) ---------------
          (local.set $e (i32.wrap_i64 (local.get $bb)))
          (local.set $rc (i32.const %E_GZHDR%))
          (br_if $fail (i32.ne (i32.and (local.get $e) (i32.const 0xffff)) (i32.const 0x8b1f)))            ;; magic
          (br_if $fail (i32.ne (i32.and (i32.shr_u (local.get $e) (i32.const 16)) (i32.const 255)) (i32.const 8))) ;; CM = deflate
          (br_if $fail (i32.and (local.get $e) (i32.const 0xe0000000)))                                    ;; reserved FLG bits
          (global.set $gzf (i32.shr_u (local.get $e) (i32.const 24)))
          (global.set $hcrc (call $crcw (i32.const -1) (local.get $bb) (i32.const 4)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 32)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 32)))
          (local.set $st (i32.const %ST_GZ1%)) (local.set $need (i32.const 48))
          (br $top))

          ;; ---- ST_GZ1 (need 48): MTIME(4) XFL OS -- skipped --------------
          (global.set $hcrc (call $crcw (global.get $hcrc) (local.get $bb) (i32.const 6)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 48)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 48)))
          (local.set $st (i32.const %ST_GZNEXT%)) (local.set $need (i32.const 0))
          (br $top))

          ;; ---- ST_GZNEXT: next optional header part, in RFC order --------
          ;; FLG bits: 1 FTEXT (ignored) 2 FHCRC 4 FEXTRA 8 FNAME 16 FCOMMENT.
          ;; Each bit is cleared when its part starts.
          (local.set $e (global.get $gzf))
          (if (i32.and (local.get $e) (i32.const 4))
            (then (global.set $gzf (i32.and (local.get $e) (i32.const -5)))
                  (local.set $st (i32.const %ST_GZXLEN%)) (local.set $need (i32.const 16)) (br $top)))
          (if (i32.and (local.get $e) (i32.const 24))
            (then ;; FNAME first, then FCOMMENT: clear the lowest of the two
                  (global.set $gzf (i32.and (local.get $e) (select (i32.const -9) (i32.const -17) (i32.and (local.get $e) (i32.const 8)))))
                  (local.set $st (i32.const %ST_GZSTR%)) (local.set $need (i32.const 8)) (br $top)))
          (if (i32.and (local.get $e) (i32.const 2))
            (then (global.set $gzf (i32.and (local.get $e) (i32.const -3)))
                  (local.set $st (i32.const %ST_GZHCRC%)) (local.set $need (i32.const 16)) (br $top)))
          (local.set $st (i32.const %ST_BLK%)) (local.set $need (i32.const 3))
          (br $top))

          ;; ---- ST_GZXLEN (need 16): FEXTRA length -------------------------
          (global.set $blen (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 0xffff)))
          (global.set $hcrc (call $crcw (global.get $hcrc) (local.get $bb) (i32.const 2)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 16)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 16)))
          (local.set $st (i32.const %ST_GZEXTRA%)) (local.set $need (i32.const 8))
          (if (i32.eqz (global.get $blen)) (then (local.set $st (i32.const %ST_GZNEXT%)) (local.set $need (i32.const 0))))
          (br $top))

          ;; ---- ST_GZEXTRA (need 8): skip blen bytes of FEXTRA data ---------
          (global.set $hcrc (call $crcw (global.get $hcrc) (local.get $bb) (i32.const 1)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 8)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 8)))
          (global.set $blen (i32.sub (global.get $blen) (i32.const 1)))
          (if (i32.eqz (global.get $blen)) (then (local.set $st (i32.const %ST_GZNEXT%)) (local.set $need (i32.const 0))))
          (br $top))

          ;; ---- ST_GZSTR (need 8): zero-terminated FNAME / FCOMMENT ---------
          (local.set $e (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 255)))
          (global.set $hcrc (call $crcw (global.get $hcrc) (local.get $bb) (i32.const 1)))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 8)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 8)))
          (if (i32.eqz (local.get $e)) (then (local.set $st (i32.const %ST_GZNEXT%)) (local.set $need (i32.const 0))))
          (br $top))

          ;; ---- ST_GZHCRC (need 16): low 16 bits of the header CRC-32 -------
          (local.set $rc (i32.const %E_GZHCRC%))
          (br_if $fail (i32.ne (i32.and (i32.wrap_i64 (local.get $bb)) (i32.const 0xffff))
                               (i32.and (i32.xor (global.get $hcrc) (i32.const -1)) (i32.const 0xffff))))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 16)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 16)))
          (local.set $st (i32.const %ST_GZNEXT%)) (local.set $need (i32.const 0))
          (br $top))

          ;; ---- ST_GZLEN (need 32): ISIZE = output length mod 2^32 ---------
          (local.set $rc (i32.const %E_GZLEN%))
          (br_if $fail (i32.ne (i32.wrap_i64 (local.get $bb)) (i32.wrap_i64 (global.get $tout))))
          (local.set $bb (i64.shr_u (local.get $bb) (i64.const 32)))
          (local.set $bc (i32.sub (local.get $bc) (i32.const 32)))
          (local.set $st (i32.const %ST_DONE%)) (local.set $need (i32.const 0))
          (local.set $rc (i32.const %S_DONE%))
          (br $out)
        ) ;; loop $top
       ) ;; $needin: input exhausted (really, or by budget).  Every buffered
       ;; bit is needed by the pending item, so nothing is handed back.
       (local.set $gb (i32.const 0))
       (local.set $rc (select (i32.const %S_AGAIN%) (i32.const %S_INPUT%) (i32.ne (local.get $iend) (global.get $iend))))
       (br $out)
      ) ;; $outfull: a byte is ready but wp == send
      (if (i32.lt_u (local.get $wp) (local.get $xend))
        (then (local.set $rc (i32.const %S_AGAIN%)) (br $out)))
      (local.set $rc (i32.const %E_LONG%))
     ) ;; $fail
     (global.set $err (local.get $rc))
    ) ;; $out
    ;; Hand-back.  Unless the step stops for input, whole bytes left in the
    ;; bit buffer are un-read, so $ip is the exact stream position (at
    ;; S_DONE: the first byte after the stream).  They are bytes read by
    ;; THIS call: a previous call left either < 8 bits (hand-back) or, if
    ;; it stopped for input, only bits of an item that needs more than all
    ;; of them -- that item has completed since and consumed them (bits are
    ;; consumed oldest first).  The count is clamped to ip-ip0 regardless,
    ;; so $ip never moves below this call's starting position.
    (if (local.get $gb)
      (then
        (local.set $n (i32.shr_u (local.get $bc) (i32.const 3)))
        (if (i32.gt_u (local.get $n) (i32.sub (local.get $ip) (local.get $ip0)))
          (then (local.set $n (i32.sub (local.get $ip) (local.get $ip0)))))
        (local.set $ip (i32.sub (local.get $ip) (local.get $n)))
        (local.set $bc (i32.sub (local.get $bc) (i32.shl (local.get $n) (i32.const 3))))
        (local.set $bb (i64.and (local.get $bb)
          (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $bc))) (i64.const 1))))))
    (global.set $bb (local.get $bb)) (global.set $bc (local.get $bc))
    (global.set $st (local.get $st)) (global.set $need (local.get $need))
    (global.set $ts (local.get $ts))
    (global.set $ip (local.get $ip))
    (global.set $wp (local.get $wp))
    (call $flush (local.get $wp))
    (global.set $tin (i64.add (global.get $tin) (i64.extend_i32_u (i32.sub (local.get $ip) (local.get $ip0)))))
    ;; optional CRC-32 of exactly the input bytes this call consumed:
    ;; [ip0, ip) is inside IN and still intact (I1).
    (if (i32.and (global.get $crcin) (i32.ne (local.get $ip) (local.get $ip0)))
      (then (global.set $icrc (call $crc32 (global.get $icrc) (local.get $ip0) (i32.sub (local.get $ip) (local.get $ip0))))))
    (global.set $optr (local.get $wp0))
    (global.set $olen (select (i32.const 0) (i32.sub (local.get $wp) (local.get $wp0)) (global.get $discard)))
    (call $res_out (local.get $rc))
;;@I     (local.set $tot (i32.add (i32.sub (local.get $ip) (local.get $ip0)) (i32.sub (local.get $wp) (local.get $wp0))))
;;@I     (global.set $c_in (i64.add (global.get $c_in) (i64.extend_i32_u (i32.sub (local.get $ip) (local.get $ip0)))))
;;@I     (global.set $c_out (i64.add (global.get $c_out) (i64.extend_i32_u (i32.sub (local.get $wp) (local.get $wp0)))))
;;@I     (if (i64.gt_u (i64.extend_i32_u (local.get $tot)) (global.get $c_maxwork)) (then (global.set $c_maxwork (i64.extend_i32_u (local.get $tot)))))
;;@I     (if (i64.gt_u (i64.extend_i32_u (i32.sub (local.get $wp) (i32.const %WB%))) (global.get $c_hw_wb))
;;@I       (then (global.set $c_hw_wb (i64.extend_i32_u (i32.sub (local.get $wp) (i32.const %WB%))))))
    (local.get $rc))

  ;; ---- host API --------------------------------------------------------
  ;; inf_init(format, flags, limit, skip)
  ;;   format 0 zlib, 1 raw deflate, 2 gzip
  ;;   flags  1 keep CRC-32 of the consumed input | 2 discard output |
  ;;          4 the output must be exactly `limit` bytes
  ;;   limit  output limit in bytes; < 0 (or NaN) = none
  ;;   skip   buffered input bytes to consume first as an opaque prefix
  ;;          (included in the input CRC, not in total_in)
  ;; Returns 0, or E_USAGE if skip exceeds the buffered input.
  (func $inf_init (export "inf_init") (param $fmt i32) (param $flags i32) (param $limit f64) (param $skip i32) (result i32)
    (if (i32.gt_u (local.get $skip) (i32.sub (global.get $iend) (global.get $ip)))
      (then (global.set $uerr (i32.const 1)) (return (i32.const %E_USAGE%))))
    (call $inf_reset (local.get $fmt) (local.get $flags)
      (select (i64.trunc_sat_f64_u (local.get $limit)) (i64.const -1) (f64.ge (local.get $limit) (f64.const 0))))
    (if (i32.and (global.get $crcin) (i32.ne (local.get $skip) (i32.const 0)))
      (then (global.set $icrc (call $crc32 (i32.const 0) (global.get $ip) (local.get $skip)))))
    (global.set $ip (i32.add (global.get $ip) (local.get $skip)))
    (call $res_out (i32.const %S_AGAIN%))
    (i32.const 0))
  (func (export "inf_step") (param $budget i32) (result i32) (call $inflate (local.get $budget)))
  ;; inf_start = inf_init + first inf_step in one call
  (func (export "inf_start") (param $fmt i32) (param $flags i32) (param $limit f64) (param $skip i32) (param $budget i32) (result i32)
    (if (call $inf_init (local.get $fmt) (local.get $flags) (local.get $limit) (local.get $skip))
      (then (return (i32.const %E_USAGE%))))
    (call $inflate (local.get $budget)))
  (func (export "out_ptr") (result i32) (global.get $optr))
  (func (export "out_len") (result i32) (global.get $olen))
  (func (export "inf_total_in") (result f64) (f64.convert_i64_u (global.get $tin)))
  (func (export "inf_total_out") (result f64) (f64.convert_i64_u (global.get $tout)))
  (func (export "inf_check") (result i32) (global.get $adler))
  (func (export "inf_crc") (result i32) (global.get $icrc))
