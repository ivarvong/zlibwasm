
  ;; Adler-32 (RFC 1950).  s1,s2 < 65521 on entry to each block; a block is
  ;; at most NMAX = 5552 bytes, the largest n with
  ;;   255*n*(n+1)/2 + (n+1)*65520 <= 2^32-1,
  ;; so neither sum can wrap before the deferred "% 65521".
  ;; Bounds: reads [p, p+len); every caller guarantees the range is inside
  ;; memory (internal callers: inside WB; export: checked by $range_ok).
  (func $adler32 (param $a i32) (param $p i32) (param $len i32) (result i32)
    (local $s1 i32) (local $s2 i32) (local $n i32) (local $w i64) (local $lo i32) (local $hi i32)
    (local.set $s1 (i32.and (local.get $a) (i32.const 0xffff)))
    (local.set $s2 (i32.shr_u (local.get $a) (i32.const 16)))
    (block $done (loop $blk
      (br_if $done (i32.eqz (local.get $len)))
      (local.set $n (select (local.get $len) (i32.const 5552) (i32.lt_u (local.get $len) (i32.const 5552))))
      (local.set $len (i32.sub (local.get $len) (local.get $n)))
      (block $t (loop $l8
        (br_if $t (i32.lt_u (local.get $n) (i32.const 8)))
        (local.set $w (i64.load align=1 (local.get $p)))
        (local.set $lo (i32.wrap_i64 (local.get $w)))
        (local.set $hi (i32.wrap_i64 (i64.shr_u (local.get $w) (i64.const 32))))
        (local.set $s1 (i32.add (local.get $s1) (i32.and (local.get $lo) (i32.const 255))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $s1 (i32.add (local.get $s1) (i32.and (i32.shr_u (local.get $lo) (i32.const 8)) (i32.const 255))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $s1 (i32.add (local.get $s1) (i32.and (i32.shr_u (local.get $lo) (i32.const 16)) (i32.const 255))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $s1 (i32.add (local.get $s1) (i32.shr_u (local.get $lo) (i32.const 24))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $s1 (i32.add (local.get $s1) (i32.and (local.get $hi) (i32.const 255))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $s1 (i32.add (local.get $s1) (i32.and (i32.shr_u (local.get $hi) (i32.const 8)) (i32.const 255))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $s1 (i32.add (local.get $s1) (i32.and (i32.shr_u (local.get $hi) (i32.const 16)) (i32.const 255))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $s1 (i32.add (local.get $s1) (i32.shr_u (local.get $hi) (i32.const 24))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $p (i32.add (local.get $p) (i32.const 8)))
        (local.set $n (i32.sub (local.get $n) (i32.const 8)))
        (br $l8)))
      (block $t1 (loop $l1
        (br_if $t1 (i32.eqz (local.get $n)))
        (local.set $s1 (i32.add (local.get $s1) (i32.load8_u (local.get $p))))
        (local.set $s2 (i32.add (local.get $s2) (local.get $s1)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (local.set $n (i32.sub (local.get $n) (i32.const 1)))
        (br $l1)))
      (local.set $s1 (i32.rem_u (local.get $s1) (i32.const 65521)))
      (local.set $s2 (i32.rem_u (local.get $s2) (i32.const 65521)))
      (br $blk)))
    (i32.or (i32.shl (local.get $s2) (i32.const 16)) (local.get $s1)))

